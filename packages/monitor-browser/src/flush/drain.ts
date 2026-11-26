/**
 * Read a response body to its end and discard it, so a large reply never
 * accumulates. Never throws; a failure goes to `onError`.
 *
 * Chromium holds a keepalive request's body against the document's 64 KiB
 * keepalive quota until its response body has been read to the end, and past
 * the quota every keepalive fetch fails. `cancel()` releases it too late for
 * the next request.
 */
export async function drainBody(
  res: Response | undefined,
  onError?: (err: unknown) => void,
): Promise<void> {
  try {
    const body = res?.body
    if (body === null || body === undefined) return
    const reader = body.getReader()
    for (;;) {
      if ((await reader.read()).done) return
    }
  } catch (err) {
    onError?.(err)
  }
}
