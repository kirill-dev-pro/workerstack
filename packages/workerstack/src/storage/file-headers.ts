// src/storage/file-headers.ts — headers for a stored file the app streams
// from its own origin: a public bucket without a public URL (a host's shared
// bucket), local storage, an R2 binding. The type is whatever the uploader
// declared, so a file declared as HTML or SVG and opened in a tab would run
// its scripts as the app, with the reader's session.

/** Types a browser runs script in when the file is opened as a page. */
const ACTIVE_CONTENT =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|application\/[\w.-]+\+xml|text\/xsl|(?:text|application)\/(?:x-)?(?:java|ecma)script|multipart\/x-mixed-replace)\s*(?:;|$)/i

/** Whether a browser would run script in a file of this type opened directly. */
export function isActiveContent(contentType: string | null): boolean {
  const type = contentType?.trim() ?? ''
  return type === '' || ACTIVE_CONTENT.test(type)
}

function sanitizeFilename(name: string): string {
  return name.replace(/["\\\r\n]/g, '')
}

/**
 * A script-capable file is downloaded rather than opened, and, should a
 * browser render it anyway, runs in an opaque origin with no script. An image
 * in `<img>` is unaffected: neither header applies to a subresource. Every
 * file gets `nosniff`, so no declared type is second-guessed into a page.
 */
export function storedFileHeaders(
  source: Headers,
  filename: string | null | undefined,
): Headers {
  const headers = new Headers(source)
  const active = isActiveContent(headers.get('Content-Type'))
  headers.set('X-Content-Type-Options', 'nosniff')
  if (!headers.get('Content-Type')?.trim())
    headers.set('Content-Type', 'application/octet-stream')
  if (active) {
    headers.set(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    )
  }
  const disposition = active ? 'attachment' : 'inline'
  if (filename) {
    headers.set(
      'Content-Disposition',
      `${disposition}; filename="${sanitizeFilename(filename)}"`,
    )
  } else if (active) {
    headers.set('Content-Disposition', 'attachment')
  }
  return headers
}
