import type { ClockSource, Directive, Timing, UploadOutcome } from '../types.js'
import { BEACON_MAX_BYTES, UPLOAD_CONTENT_TYPE, uploadUrl } from './beacon.js'
import { ClockSync } from './clock-sync.js'
import { deadlineSignal, sleepUntil } from './deadline.js'
import { DIRECTIVE_HEADER, parseDirective } from './directive.js'
import { drainBody } from './drain.js'
import type { Chunk } from './idb.js'

/**
 * Chunked `fetch()` POSTs on every browser — no streaming request bodies, not
 * even as a Chromium fast path: two upload paths mean two backpressure
 * behaviours inside someone else's player, and the divergent one produces
 * Safari-only bug reports we cannot reproduce. Batches are already ~32 KB or
 * 60 s, so batch granularity paces congestion without streaming.
 *
 * Also runs the four-timestamp clock exchange: this is the only place that
 * reads a response's headers, which `sendBeacon` cannot.
 */

/** The header carrying the edge's receive time (`t2`), in wall milliseconds. */
export const RECV_HEADER = 'x-moqtap-recv-ms'
/** The header carrying the edge's send time (`t3`), in wall milliseconds. */
export const SEND_HEADER = 'x-moqtap-send-ms'
/** The header naming the ingest PoP that stamped `t2` and `t3`. */
export const POP_HEADER = 'x-moqtap-pop'

/**
 * The clock exchange's endpoint: `clock` beside the upload path, so
 * `https://moqgest.com/v1/ingest` probes `https://moqgest.com/v1/clock`.
 * `null` when the endpoint is not a URL.
 */
export function clockEndpoint(endpoint: string): string | null {
  try {
    const u = new URL('clock', endpoint)
    u.search = ''
    u.hash = ''
    return u.toString()
  } catch {
    return null
  }
}

export interface UploaderOptions {
  readonly endpoint: string
  readonly apiKey: string
  /** `Limits.uploadMaxAttempts`. Default 5. */
  readonly maxAttempts?: number
  /**
   * `Limits.uploadTimeoutMs` — how long one request may go unanswered before it
   * is abandoned. Default 10 s. `0` disables it, leaving a request to hang for
   * as long as the transport allows.
   */
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
  /** Monotonic time for `t1` and `t4`. */
  readonly clock?: ClockSource
  readonly sleep?: (ms: number) => Promise<void>
  readonly backoffMs?: (attempt: number) => number
  /** Where exchanges are folded in, for the body's `clk`. Default: private. */
  readonly clockSync?: ClockSync
  readonly headers?: Readonly<Record<string, string>>
  readonly onInternalError?: (err: unknown) => void
  /** Called with the `timing` an accepted upload or a clock exchange states. */
  readonly onTiming?: (timing: Timing) => void
}

const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_BACKOFF_MS = 30_000

/**
 * 4xx codes that are not the client's fault and do carry a retry: request
 * timeout, too-early, rate limiting. Every other 4xx is terminal — retrying
 * would repeat a rejection forever, and counting a drop beats spinning.
 */
const RETRYABLE_4XX = new Set([408, 425, 429])

const defaultBackoff = (attempt: number): number => {
  const base = Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt)
  // Jitter, because a relay that dropped every session's upload at once gets
  // every session's retry back at once without it.
  return Math.round(base * (0.75 + Math.random() * 0.5))
}

const platformClock: ClockSource = {
  now: () => performance.now(),
  wall: () => Date.now(),
}

const numberFrom = (v: string | null): number | undefined => {
  if (v === null) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

export class Uploader {
  private readonly _endpoint: string
  private readonly _apiKey: string
  private readonly _maxAttempts: number
  private readonly _fetch: typeof fetch | undefined
  private readonly _clock: ClockSource
  private readonly _timeoutMs: number
  private readonly _sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly _backoff: (attempt: number) => number
  private readonly _sync: ClockSync
  private readonly _headers: Readonly<Record<string, string>>
  private readonly _onError: ((err: unknown) => void) | undefined
  private readonly _onTiming: ((timing: Timing) => void) | undefined
  private _terminalDrops = 0
  private _retries = 0

  constructor(o: UploaderOptions) {
    this._endpoint = o.endpoint
    this._apiKey = o.apiKey
    this._maxAttempts = Math.max(1, o.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
    this._timeoutMs = Math.max(0, o.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    this._fetch = o.fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch
    this._clock = o.clock ?? platformClock
    // `sleepUntil` takes the signal as a second argument and clears its own
    // timer; an injected one need not, and `_wait` races it either way.
    this._sleep = o.sleep ?? sleepUntil
    this._backoff = o.backoffMs ?? defaultBackoff
    this._sync = o.clockSync ?? new ClockSync()
    this._headers = o.headers ?? {}
    this._onError = o.onInternalError
    this._onTiming = o.onTiming
  }

  /** The exchanges so far. */
  get clockSync(): ClockSync {
    return this._sync
  }

  /** Chunks refused with a terminal status and dropped rather than retried. */
  get terminalDrops(): number {
    return this._terminalDrops
  }

  get retries(): number {
    return this._retries
  }

  /**
   * Send one sealed chunk. **Never throws into the caller** — a rejected
   * promise here would land in whatever the page is doing at the time.
   *
   * Retries transient failures with backoff up to `maxAttempts`; a terminal 4xx
   * is counted and reported so the caller deletes the chunk rather than keeping
   * a body ingest will always refuse.
   *
   * Every wait is bounded: each request carries `upload.timeoutMs`, and
   * `signal` — the caller's overall deadline, `upload.drainDeadlineMs` for
   * `flush()` and `end()` — ends the fetch, the backoff sleep and the retry loop
   * together. A deadline that expires returns a **non-terminal** failure, so
   * the caller keeps the chunk and sends it again later instead of losing it.
   *
   * `keepalive` lets a request outlive the page, for a body sent as the page is
   * hidden. The platform caps keepalive bodies, so a larger one goes without it.
   */
  async send(c: Chunk, signal?: AbortSignal, keepalive = false): Promise<UploadOutcome> {
    const doFetch = this._fetch
    if (doFetch === undefined) {
      // No fetch at all: not transient, but not the chunk's fault either. The
      // caller keeps it, and the persistence is what makes that survivable.
      return { ok: false, terminal: false }
    }
    let lastStatus: number | undefined
    let delayMs = 0
    // A function, not `signal?.aborted` inline: the property is `readonly` and
    // the compiler will happily narrow it to `false` for the rest of the loop,
    // which would silently delete the second check.
    const outOfTime = (): boolean => signal?.aborted ?? false
    for (let attempt = 0; attempt < this._maxAttempts; attempt += 1) {
      if (outOfTime()) break
      if (attempt > 0) {
        this._retries += 1
        if (delayMs > 0) await this._wait(delayMs, signal)
        if (outOfTime()) break
      }
      c.attempts += 1
      const epoch = this._sync.epoch
      const t1 = this._clock.now()
      const deadline = deadlineSignal(this._timeoutMs, signal)
      let res: Response
      let t4: number
      try {
        // Credentials in the URL and a safelisted type, so the request needs
        // no CORS preflight; see `uploadUrl`. Gzip is declared by the body's
        // own preamble.
        const url = uploadUrl(this._endpoint, this._apiKey, c.idempotencyKey, c.instanceId)
        res = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': UPLOAD_CONTENT_TYPE, ...this._headers },
          body: c.bytes as unknown as BodyInit,
          ...(keepalive && c.bytes.byteLength <= BEACON_MAX_BYTES ? { keepalive: true } : {}),
          ...(deadline.signal !== undefined ? { signal: deadline.signal } : {}),
        })
        t4 = this._clock.now()
        // On every status, under the same deadline: see `drainBody`.
        await drainBody(res, this._onError)
      } catch (err) {
        // Network failure, CORS refusal, timeout, abort. Transient by
        // assumption — a timed-out request must not be terminal, or the chunk
        // would be dropped for the endpoint's sins rather than kept.
        this._onError?.(err)
        delayMs = this._backoff(attempt)
        continue
      } finally {
        // The timer goes when the fetch settles, on every path out of the try:
        // a leaked timer per upload would just move the interference.
        deadline.clear()
      }
      lastStatus = res.status
      const serverWallMs = this._note(res, t1, t4, epoch)
      if (res.ok) {
        const directive = this._directive(res)
        if (directive?.timing !== undefined) this._onTiming?.(directive.timing)
        return {
          ok: true,
          status: res.status,
          terminal: false,
          ...(serverWallMs !== undefined ? { serverWallMs } : {}),
          ...(directive !== undefined ? { directive } : {}),
        }
      }
      if (res.status >= 400 && res.status < 500 && !RETRYABLE_4XX.has(res.status)) {
        this._terminalDrops += 1
        return { ok: false, status: res.status, terminal: true }
      }
      // 5xx, or one of the retryable 4xx. `Retry-After` is the server telling us
      // what it wants; non-interference means we take the instruction rather than our own
      // backoff, since the server is the one under load.
      delayMs = this._retryAfterMs(res) ?? this._backoff(attempt)
    }
    return lastStatus === undefined
      ? { ok: false, terminal: false }
      : { ok: false, status: lastStatus, terminal: false }
  }

  /**
   * The backoff wait, bounded by the caller's deadline: without it a drain that
   * has already blown its deadline still sits out a 30 s backoff, and `end()`
   * would be bounded on its fetches only. The injected `sleep` gets the signal
   * too ({@link sleepUntil} clears its own timer with it), but the race is what
   * makes the bound hold even when a test injects a one-argument fake.
   */
  private async _wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
      await this._sleep(ms)
      return
    }
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        signal.removeEventListener('abort', finish)
        resolve()
      }
      signal.addEventListener('abort', finish, { once: true })
      void this._sleep(ms, signal).then(finish, finish)
    })
  }

  /**
   * Fold this exchange into the clock window when ingest stamped both times,
   * and return ingest's send time, else the one-second `Date` header.
   */
  private _note(res: Response, t1: number, t4: number, epoch: number): number | undefined {
    try {
      const t2 = numberFrom(res.headers.get(RECV_HEADER))
      const t3 = numberFrom(res.headers.get(SEND_HEADER))
      if (t2 !== undefined && t3 !== undefined) {
        this._sync.sample(t1, t2, t3, t4, epoch, res.headers.get(POP_HEADER))
      }
      if (t3 !== undefined) return t3
      const parsed = Date.parse(res.headers.get('date') ?? '')
      return Number.isFinite(parsed) ? parsed : undefined
    } catch (err) {
      this._onError?.(err)
      return undefined
    }
  }

  /**
   * One clock exchange with no body, `POST /v1/clock`, so an epoch has a
   * sample before its first body is sealed. One attempt, bounded by the
   * upload timeout; never throws.
   */
  async probe(instanceId: string, signal?: AbortSignal): Promise<boolean> {
    const doFetch = this._fetch
    const endpoint = clockEndpoint(this._endpoint)
    if (doFetch === undefined || endpoint === null) return false
    const deadline = deadlineSignal(this._timeoutMs, signal)
    try {
      const epoch = this._sync.epoch
      const t1 = this._clock.now()
      const res = await doFetch(uploadUrl(endpoint, this._apiKey, undefined, instanceId), {
        method: 'POST',
        ...(deadline.signal !== undefined ? { signal: deadline.signal } : {}),
      })
      const t4 = this._clock.now()
      await drainBody(res, this._onError)
      this._note(res, t1, t4, epoch)
      const timing = res.ok ? this._directive(res)?.timing : undefined
      if (timing !== undefined) this._onTiming?.(timing)
      return res.ok
    } catch (err) {
      this._onError?.(err)
      return false
    } finally {
      deadline.clear()
    }
  }

  /** Ingest's directive, if it sent one the collector can read. */
  private _directive(res: Response): Directive | undefined {
    try {
      return parseDirective(res.headers.get(DIRECTIVE_HEADER))
    } catch (err) {
      this._onError?.(err)
      return undefined
    }
  }

  private _retryAfterMs(res: Response): number | undefined {
    try {
      const raw = res.headers.get('retry-after')
      if (raw === null) return undefined
      const seconds = Number(raw)
      if (Number.isFinite(seconds)) return Math.max(0, Math.min(MAX_BACKOFF_MS, seconds * 1000))
      const at = Date.parse(raw)
      if (!Number.isFinite(at)) return undefined
      return Math.max(0, Math.min(MAX_BACKOFF_MS, at - this._clock.wall()))
    } catch (err) {
      this._onError?.(err)
      return undefined
    }
  }
}
