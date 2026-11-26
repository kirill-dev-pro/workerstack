// src/storage/s3.ts — S3 on fetch + SigV4, so the adapter runs outside Bun.
import type {
  EraseResult,
  PresignGetOptions,
  PresignPutOptions,
  StorageAdapter,
} from './index'

import { presignUrl, signRequest, type SigV4Credentials } from './sigv4'

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

interface S3Config {
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  endpoint?: string
  publicUrl?: string
  /** Injected in tests; defaults to the global fetch. */
  fetch?: Fetch
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

type StoredVersion = { versionId: string | null; isDeleteMarker: boolean }

const VERSION_ENTRY = /<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g
const xmlField = (xml: string, name: string): string | undefined => {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)
  return match ? decodeXml(match[1]!) : undefined
}

/**
 * Tigris's answer for a version a fork inherited from its source bucket: only
 * the source may delete it.
 */
const INHERITED_VERSION = /invalid object version id/i

export class S3StorageAdapter implements StorageAdapter {
  private readonly base: string
  private readonly credentials: SigV4Credentials
  private readonly publicUrl?: string
  private readonly fetchFn: Fetch

  constructor(cfg: S3Config) {
    const endpoint = (
      cfg.endpoint ?? `https://s3.${cfg.region}.amazonaws.com`
    ).replace(/\/$/, '')
    this.base = `${endpoint}/${cfg.bucket}`
    this.credentials = {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      region: cfg.region,
    }
    this.publicUrl = cfg.publicUrl
    this.fetchFn = cfg.fetch ?? ((input, init) => globalThis.fetch(input, init))
  }

  private objectUrl(key: string): string {
    return `${this.base}/${key.split('/').map(encodeURIComponent).join('/')}`
  }

  private async send(
    method: string,
    url: string,
    body?: ArrayBuffer,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const signed = await signRequest({
      method,
      url,
      headers,
      body: body ?? null,
      credentials: this.credentials,
    })
    return this.fetchFn(url, { method, headers: signed, body })
  }

  async upload(
    fileId: string,
    data: Blob | ArrayBuffer,
    contentType: string,
  ): Promise<void> {
    const bytes = data instanceof Blob ? await data.arrayBuffer() : data
    const res = await this.send('PUT', this.objectUrl(fileId), bytes, {
      'content-type': contentType,
    })
    if (!res.ok) {
      throw new Error(
        `[workerstack] S3 upload failed (${res.status}): ${await res.text()}`,
      )
    }
  }

  async get(fileId: string): Promise<Response> {
    const res = await this.send('GET', this.objectUrl(fileId))
    if (res.status === 404) return new Response('Not found', { status: 404 })
    if (!res.ok) {
      throw new Error(`[workerstack] S3 get failed (${res.status})`)
    }
    return new Response(res.body, {
      headers: {
        'Content-Type':
          res.headers.get('content-type') || 'application/octet-stream',
      },
    })
  }

  async delete(fileId: string): Promise<void> {
    const res = await this.send('DELETE', this.objectUrl(fileId))
    if (!res.ok && res.status !== 404) {
      throw new Error(`[workerstack] S3 delete failed (${res.status})`)
    }
  }

  async exists(fileId: string): Promise<boolean> {
    return (await this.stat(fileId)) !== null
  }

  async stat(
    key: string,
  ): Promise<{ size: number; contentType: string } | null> {
    const res = await this.send('HEAD', this.objectUrl(key))
    if (!res.ok) return null
    return {
      size: Number(res.headers.get('content-length') ?? 0),
      contentType: res.headers.get('content-type') ?? '',
    }
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = []
    let token: string | undefined
    do {
      const url = new URL(this.base)
      url.searchParams.set('list-type', '2')
      url.searchParams.set('prefix', prefix)
      if (token) url.searchParams.set('continuation-token', token)
      const res = await this.send('GET', url.toString())
      if (!res.ok) {
        throw new Error(`[workerstack] S3 list failed (${res.status})`)
      }
      const xml = await res.text()
      for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
        keys.push(decodeXml(match[1]!))
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? decodeXml(
            /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(
              xml,
            )?.[1] ?? '',
          )
        : undefined
    } while (token)
    return keys
  }

  /** Every version and delete marker of exactly `key`. */
  private async versionsOf(key: string): Promise<StoredVersion[]> {
    const versions: StoredVersion[] = []
    let marker: { key: string; versionId?: string } | undefined
    const seen = new Set<string>()
    do {
      const url = new URL(this.base)
      url.searchParams.set('versions', '')
      url.searchParams.set('prefix', key)
      if (marker) {
        url.searchParams.set('key-marker', marker.key)
        if (marker.versionId)
          url.searchParams.set('version-id-marker', marker.versionId)
      }
      const res = await this.send('GET', url.toString())
      if (!res.ok) {
        throw new Error(`[workerstack] S3 version list failed (${res.status})`)
      }
      const xml = await res.text()
      for (const entry of xml.matchAll(VERSION_ENTRY)) {
        if (xmlField(entry[2]!, 'Key') !== key) continue
        const versionId = xmlField(entry[2]!, 'VersionId')
        versions.push({
          versionId: versionId && versionId !== 'null' ? versionId : null,
          isDeleteMarker: entry[1] === 'DeleteMarker',
        })
      }
      const nextKey = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? xmlField(xml, 'NextKeyMarker')
        : undefined
      const next = nextKey
        ? { key: nextKey, versionId: xmlField(xml, 'NextVersionIdMarker') }
        : undefined
      const nextId = next ? `${next.key}\n${next.versionId ?? ''}` : ''
      marker = next && !seen.has(nextId) ? next : undefined
      if (marker) seen.add(nextId)
    } while (marker)
    return versions
  }

  async erase(key: string): Promise<EraseResult> {
    let erased = 0
    let inherited = 0
    for (const version of await this.versionsOf(key)) {
      const url = new URL(this.objectUrl(key))
      if (version.versionId)
        url.searchParams.set('versionId', version.versionId)
      const res = await this.send('DELETE', url.toString())
      if (res.ok || res.status === 404) {
        if (!version.isDeleteMarker) erased += 1
        continue
      }
      const body = await res.text()
      if (
        res.status === 400 &&
        version.versionId &&
        INHERITED_VERSION.test(body)
      ) {
        if (!version.isDeleteMarker) inherited += 1
        continue
      }
      throw new Error(`[workerstack] S3 erase failed (${res.status})`)
    }
    // Deleting a fork's own delete marker may have uncovered an inherited copy.
    if (inherited > 0 && (await this.stat(key))) await this.delete(key)
    return { erased, inherited }
  }

  // The content type is not signed: confirmUpload checks the stored type.
  // A content length is: S3 then refuses a body of any other size.
  async presignPut(key: string, opts: PresignPutOptions): Promise<string> {
    const { contentLength } = opts
    if (
      contentLength !== undefined &&
      (!Number.isSafeInteger(contentLength) || contentLength < 0)
    ) {
      throw new Error(
        `[workerstack] presignPut: contentLength must be a non-negative integer, got ${contentLength}`,
      )
    }
    return presignUrl({
      method: 'PUT',
      url: this.objectUrl(key),
      credentials: this.credentials,
      expiresIn: opts.expiresIn,
      signedHeaders:
        contentLength === undefined
          ? undefined
          : { 'content-length': String(contentLength) },
    })
  }

  async presignGet(key: string, opts: PresignGetOptions): Promise<string> {
    return presignUrl({
      method: 'GET',
      url: this.objectUrl(key),
      credentials: this.credentials,
      expiresIn: opts.expiresIn,
    })
  }

  publicUrlFor(key: string): string | undefined {
    if (!this.publicUrl) return undefined
    return `${this.publicUrl.replace(/\/$/, '')}/${key}`
  }
}
