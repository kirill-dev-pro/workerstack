import { expect, setSystemTime, test } from 'bun:test'

import { S3StorageAdapter } from './s3'

type Seen = { method: string; url: string; headers: Headers; body: string }

function fakeS3(respond: (seen: Seen) => Response | Promise<Response>): {
  fetch: typeof fetch
  seen: Seen[]
} {
  const seen: Seen[] = []
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const entry = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: await request.text(),
    }
    seen.push(entry)
    return respond(entry)
  }) as typeof fetch
  return { fetch: f, seen }
}

const config = {
  bucket: 'media',
  region: 'auto',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  endpoint: 'https://storage.example.test',
}

test('upload PUTs the bytes with the content type and a signature', async () => {
  const s3 = fakeS3(() => new Response(null, { status: 200 }))
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  await adapter.upload(
    'media/a.txt',
    new TextEncoder().encode('hi').buffer,
    'text/plain',
  )
  expect(s3.seen[0]!.method).toBe('PUT')
  expect(s3.seen[0]!.url).toBe('https://storage.example.test/media/media/a.txt')
  expect(s3.seen[0]!.headers.get('content-type')).toBe('text/plain')
  expect(s3.seen[0]!.headers.get('authorization')).toStartWith(
    'AWS4-HMAC-SHA256 ',
  )
  expect(s3.seen[0]!.body).toBe('hi')
})

test('upload throws on a non-2xx answer', async () => {
  const s3 = fakeS3(() => new Response('denied', { status: 403 }))
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  await expect(
    adapter.upload('media/a.txt', new ArrayBuffer(1), 'text/plain'),
  ).rejects.toThrow(/403/)
})

test('get streams the object with its stored content type', async () => {
  const s3 = fakeS3(
    () => new Response('bytes', { headers: { 'content-type': 'image/png' } }),
  )
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  const res = await adapter.get('media/p.png')
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('image/png')
  expect(await res.text()).toBe('bytes')
})

test('get answers 404 when the object is missing', async () => {
  const s3 = fakeS3(() => new Response('<Error/>', { status: 404 }))
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  expect((await adapter.get('media/none')).status).toBe(404)
})

test('stat and exists use HEAD', async () => {
  const s3 = fakeS3((seen) =>
    seen.url.endsWith('/missing')
      ? new Response(null, { status: 404 })
      : new Response(null, {
          headers: { 'content-length': '42', 'content-type': 'image/jpeg' },
        }),
  )
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  expect(await adapter.stat('media/x.jpg')).toEqual({
    size: 42,
    contentType: 'image/jpeg',
  })
  expect(await adapter.stat('media/missing')).toBeNull()
  expect(await adapter.exists('media/x.jpg')).toBe(true)
  expect(s3.seen.every((s) => s.method === 'HEAD')).toBe(true)
})

test('delete sends DELETE', async () => {
  const s3 = fakeS3(() => new Response(null, { status: 204 }))
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  await adapter.delete('media/a.txt')
  expect(s3.seen[0]!.method).toBe('DELETE')
})

test('list follows continuation tokens and decodes XML entities', async () => {
  const pages = [
    `<ListBucketResult><Contents><Key>media/a__transforms/x&amp;y.webp</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>t1</NextContinuationToken></ListBucketResult>`,
    `<ListBucketResult><Contents><Key>media/a__transforms/z.webp</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>`,
  ]
  const s3 = fakeS3(() => new Response(pages.shift()!))
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  expect(await adapter.list('media/a__transforms/')).toEqual([
    'media/a__transforms/x&y.webp',
    'media/a__transforms/z.webp',
  ])
  const second = new URL(s3.seen[1]!.url)
  expect(second.searchParams.get('list-type')).toBe('2')
  expect(second.searchParams.get('continuation-token')).toBe('t1')
})

const versionsPage = (
  entries: { kind: 'Version' | 'DeleteMarker'; key: string; id: string }[],
  next?: { key: string; id: string },
) =>
  `<ListVersionsResult>${entries
    .map(
      (e) =>
        `<${e.kind}><Key>${e.key}</Key><VersionId>${e.id}</VersionId></${e.kind}>`,
    )
    .join('')}<IsTruncated>${next ? 'true' : 'false'}</IsTruncated>${
    next
      ? `<NextKeyMarker>${next.key}</NextKeyMarker><NextVersionIdMarker>${next.id}</NextVersionIdMarker>`
      : ''
  }</ListVersionsResult>`

test('erase deletes every version and delete marker of exactly the key', async () => {
  const pages = [
    versionsPage(
      [
        { kind: 'Version', key: 'media/a.jpg', id: 'v2' },
        { kind: 'Version', key: 'media/a.jpg', id: 'v1' },
      ],
      { key: 'media/a.jpg', id: 'v1' },
    ),
    versionsPage([
      { kind: 'DeleteMarker', key: 'media/a.jpg', id: 'm1' },
      // Shares the prefix, is another file: stays.
      { kind: 'Version', key: 'media/a.jpg2', id: 'v9' },
    ]),
  ]
  const s3 = fakeS3((seen) =>
    seen.method === 'GET'
      ? new Response(pages.shift()!)
      : new Response(null, { status: 204 }),
  )
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })

  expect(await adapter.erase('media/a.jpg')).toEqual({
    erased: 2,
    inherited: 0,
  })
  const listed = s3.seen.filter((seen) => seen.method === 'GET')
  expect(new URL(listed[0]!.url).searchParams.has('versions')).toBe(true)
  expect(new URL(listed[0]!.url).searchParams.get('prefix')).toBe('media/a.jpg')
  expect(new URL(listed[1]!.url).searchParams.get('key-marker')).toBe(
    'media/a.jpg',
  )
  expect(new URL(listed[1]!.url).searchParams.get('version-id-marker')).toBe(
    'v1',
  )
  const deleted = s3.seen
    .filter((seen) => seen.method === 'DELETE')
    .map((seen) => {
      const url = new URL(seen.url)
      return `${url.pathname} ${url.searchParams.get('versionId')}`
    })
  expect(deleted).toEqual([
    '/media/media/a.jpg v2',
    '/media/media/a.jpg v1',
    '/media/media/a.jpg m1',
  ])
  for (const seen of s3.seen) {
    expect(seen.headers.get('authorization')).toContain('AWS4-HMAC-SHA256')
  }
})

test('erase writes nothing when the key has no stored version', async () => {
  const s3 = fakeS3(() => new Response(versionsPage([])))
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  expect(await adapter.erase('media/gone.jpg')).toEqual({
    erased: 0,
    inherited: 0,
  })
  expect(s3.seen.map((seen) => seen.method)).toEqual(['GET'])
})

test('erase in a fork hides a version it inherited and counts it', async () => {
  const s3 = fakeS3((seen) => {
    if (seen.method === 'GET')
      return new Response(
        versionsPage([
          { kind: 'Version', key: 'media/a.jpg', id: 'own' },
          { kind: 'Version', key: 'media/a.jpg', id: 'source' },
        ]),
      )
    const versionId = new URL(seen.url).searchParams.get('versionId')
    if (seen.method === 'DELETE' && versionId === 'source')
      return new Response(
        '<Error><Code>InvalidArgument</Code><Message>Invalid object version id</Message></Error>',
        { status: 400 },
      )
    // The inherited copy is visible again until a plain delete hides it.
    if (seen.method === 'HEAD') return new Response(null, { status: 200 })
    return new Response(null, { status: 204 })
  })
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })

  expect(await adapter.erase('media/a.jpg')).toEqual({
    erased: 1,
    inherited: 1,
  })
  const last = s3.seen.at(-1)!
  expect(last.method).toBe('DELETE')
  expect(new URL(last.url).searchParams.has('versionId')).toBe(false)
})

test('erase throws when a version cannot be deleted', async () => {
  const s3 = fakeS3((seen) =>
    seen.method === 'GET'
      ? new Response(
          versionsPage([{ kind: 'Version', key: 'media/a.jpg', id: 'v1' }]),
        )
      : new Response('<Error><Code>AccessDenied</Code></Error>', {
          status: 403,
        }),
  )
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  await expect(adapter.erase('media/a.jpg')).rejects.toThrow(
    'S3 erase failed (403)',
  )
})

test('presignPut and presignGet sign without network', async () => {
  const s3 = fakeS3(() => {
    throw new Error('presign must not call fetch')
  })
  const adapter = new S3StorageAdapter({ ...config, fetch: s3.fetch })
  const put = new URL(
    await adapter.presignPut('media/a.jpg', { expiresIn: 900 }),
  )
  const get = new URL(
    await adapter.presignGet('media/a.jpg', { expiresIn: 900 }),
  )
  expect(put.pathname).toBe('/media/media/a.jpg')
  expect(put.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
  expect(put.searchParams.get('X-Amz-Signature')).not.toBe(
    get.searchParams.get('X-Amz-Signature'),
  )
})

test('presignPut signs a content length when given one', async () => {
  const adapter = new S3StorageAdapter(config)
  // One instant for every signature, so they differ only by what is signed.
  const sign = async (contentLength?: number) => {
    setSystemTime(new Date('2026-11-25T12:00:00.000Z'))
    try {
      return new URL(
        await adapter.presignPut('media/a.mp4', {
          expiresIn: 900,
          contentLength,
        }),
      )
    } finally {
      setSystemTime()
    }
  }
  const sized = await sign(42)
  const unsized = await sign()
  expect(sized.searchParams.get('X-Amz-SignedHeaders')).toBe(
    'content-length;host',
  )
  expect(unsized.searchParams.get('X-Amz-SignedHeaders')).toBe('host')
  // Another length is another signature, so a body of another size fails.
  expect((await sign(43)).searchParams.get('X-Amz-Signature')).not.toBe(
    sized.searchParams.get('X-Amz-Signature'),
  )
})

test('presignPut refuses a content length that is not a byte count', async () => {
  const adapter = new S3StorageAdapter(config)
  for (const contentLength of [-1, 1.5, Number.NaN]) {
    await expect(
      adapter.presignPut('media/a.mp4', { expiresIn: 900, contentLength }),
    ).rejects.toThrow('contentLength')
  }
})

test('publicUrlFor joins the public base and the key', () => {
  const adapter = new S3StorageAdapter({
    ...config,
    publicUrl: 'https://cdn.test/',
  })
  expect(adapter.publicUrlFor('media/a.jpg')).toBe(
    'https://cdn.test/media/a.jpg',
  )
  expect(new S3StorageAdapter(config).publicUrlFor('media/a.jpg')).toBe(
    undefined,
  )
})
