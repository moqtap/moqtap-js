/**
 * A `fetch` with Chromium's keepalive quota: a document's in-flight keepalive
 * request bodies share 64 KiB, a request that would exceed it fails at once with
 * `TypeError('Failed to fetch')` and never reaches the server, and a request's
 * bytes come back only once its response body has been read to the end.
 */

import { clockProbe, type Post } from './uploads.js'

export const KEEPALIVE_QUOTA_BYTES = 64 * 1024

export function keepaliveQuotaFetch(status = 202): {
  posts: Post[]
  refused: number
  /** Keepalive bytes not yet released. */
  inFlight: () => number
  impl: typeof fetch
} {
  let held = 0
  const out = {
    posts: [] as Post[],
    refused: 0,
    inFlight: () => held,
    impl: (async (url: string, init: RequestInit = {}) => {
      const clock = clockProbe(url)
      if (clock !== undefined) return clock
      const body =
        init.body instanceof Blob
          ? new Uint8Array(await init.body.arrayBuffer())
          : new Uint8Array(init.body as unknown as ArrayBufferLike as never)
      const charged = init.keepalive === true ? body.byteLength : 0
      if (held + charged > KEEPALIVE_QUOTA_BYTES) {
        out.refused += 1
        throw new TypeError('Failed to fetch')
      }
      held += charged
      out.posts.push({ url, body })
      let sent = false
      // No read-ahead: the bytes come back on the read that finds the end.
      const reply = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            if (!sent) {
              sent = true
              c.enqueue(new TextEncoder().encode('{"ok":true}'))
              return
            }
            held -= charged
            c.close()
          },
        },
        { highWaterMark: 0 },
      )
      return new Response(reply, { status })
    }) as unknown as typeof fetch,
  }
  return out
}
