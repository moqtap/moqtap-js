import { DEFAULT_UPLOAD } from '../api/defaults.js'
import type { Mono, SealReason } from '../types.js'

/**
 * The sealing schedule, front-loaded then backing off: at `ready`, then +45 s,
 * then every 60 s or every 32 KB accumulated, whichever comes first, where the
 * caller decides how bytes are counted (compressed, while detail is raised). The
 * `ready` seal carries setup and the handshake, so a session that dies during
 * establishment is not lost, and +45 s lands its first rollups before the
 * steady interval. A steady session carries little new information per
 * interval, so there is one early seal, not several. No gap between seals
 * exceeds 60 s, so a 12-hour channel stays visible throughout and a crash loses
 * at most 60 seconds.
 *
 * Decides only when a chunk is *sealed*, never when it is released — that is
 * `pacer.ts`. If pressure could stretch the sealing interval, the "at most 60
 * seconds" bound would fail exactly when congestion makes a crash likely.
 *
 * Timers are injected so the schedule can be tested as the state machine it is,
 * without fake timers or wall-clock sleeps in the suite.
 */

/** The timer surface the schedule needs. Defaults to the platform's. */
export interface TimerSource {
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

export interface FlushScheduleOptions {
  /**
   * Called with the reason a seal is due. Must not throw; a throw here is the
   * schedule's own failure path and is routed to `onInternalError`.
   */
  readonly onFlush: (reason: SealReason) => void
  /** The 32 KB. A byte count, so `Limits.flushByteThreshold` carries it. */
  readonly byteThreshold: number
  /** The front-loaded offsets from `ready`. Default `DEFAULT_UPLOAD.earlyFlushesMs`. */
  readonly earlyFlushesMs?: readonly number[]
  /** The steady interval once the early phase is over. Default `DEFAULT_UPLOAD.intervalMs`. */
  readonly intervalMs?: number
  readonly timers?: TimerSource
  /** Monotonic now, ms, for the times a body states its next seal at. Default `performance.now()`. */
  readonly now?: () => Mono
  readonly onInternalError?: (err: unknown) => void
}

const platformTimers: TimerSource = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => {
    clearTimeout(h as ReturnType<typeof setTimeout>)
  },
}

export class FlushSchedule {
  private readonly _onFlush: (reason: SealReason) => void
  private readonly _onError: ((err: unknown) => void) | undefined
  private readonly _threshold: number
  private readonly _early: readonly number[]
  private readonly _intervalMs: number
  private readonly _timers: TimerSource
  private readonly _now: () => Mono

  private _handles: unknown[] = []
  /** When each pending ready or early seal is due. */
  private readonly _earlyAt = new Map<unknown, Mono>()
  /** When the interval seal is due. */
  private _intervalAt: Mono | undefined
  /** The next seal a body stated: no re-arm moves the interval past it. */
  private _promised: Mono | undefined
  /** An interval or byte seal is running: its first body restarts the interval. */
  private _restarting = false
  private _intervalHandle: unknown
  private _byteHandle: unknown
  /** A shorter interval ingest asked for, until its timer ends it. */
  private _shortMs: number | undefined
  private _shortHandle: unknown
  private _bytes = 0
  private _started = false
  private _stopped = false
  private _readied = false
  private _startedAt: Mono = 0

  constructor(o: FlushScheduleOptions) {
    this._onFlush = o.onFlush
    this._onError = o.onInternalError
    this._threshold = Math.max(1, o.byteThreshold)
    this._early = (o.earlyFlushesMs ?? DEFAULT_UPLOAD.earlyFlushesMs)
      .filter((n) => n > 0)
      .sort((a, b) => a - b)
    this._intervalMs = Math.max(1, o.intervalMs ?? DEFAULT_UPLOAD.intervalMs)
    this._timers = o.timers ?? platformTimers
    this._now = o.now ?? (() => performance.now())
  }

  /**
   * When the next seal is due, stated by the body being sealed now; no later
   * change of interval moves it past this. A seal due by now is the body
   * being sealed, so it is dropped rather than stated. `now` is the body's
   * `through`: the first body of an interval or byte seal counts the
   * restarted interval from there, so it states its `through` plus the
   * interval. Undefined once stopped.
   */
  promiseNext(now: Mono = this._now()): Mono | undefined {
    if (!this._started || this._stopped) return undefined
    for (const [h, t] of this._earlyAt) {
      if (t > now) continue
      this._timers.clearTimer(h)
      this._earlyAt.delete(h)
    }
    if (this._intervalAt !== undefined && this._intervalAt <= now) {
      this._promised = undefined
      this._rearmInterval(now)
    } else if (this._restarting) {
      this._promised = undefined
      this._rearmInterval(now)
    }
    this._restarting = false
    let at = this._intervalAt
    for (const t of this._earlyAt.values()) if (at === undefined || t < at) at = t
    if (at !== undefined) this._promised = at
    return at
  }

  /** Monotonic time the schedule was armed. Every offset below is relative to it. */
  get startedAt(): Mono {
    return this._startedAt
  }

  /** Bytes accumulated since the last seal of any kind. */
  get pendingBytes(): number {
    return this._bytes
  }

  /**
   * Arm the schedule. The opening `ready` flush is emitted on a zero-delay
   * timer rather than synchronously, so `start()` never re-enters its caller's
   * stack.
   */
  start(nowMono: Mono): void {
    if (this._started || this._stopped) return
    this._started = true
    this._arm(nowMono)
  }

  /**
   * The first session's draft is known, so there is a setup record to send.
   * Seals now and counts the early flushes from here rather than from
   * `start()`, which may have run long before the player connected. Once.
   */
  ready(nowMono: Mono): void {
    if (!this._started || this._stopped || this._readied) return
    this._readied = true
    for (const h of this._handles) this._timers.clearTimer(h)
    this._handles = []
    this._earlyAt.clear()
    this._intervalHandle = undefined
    this._intervalAt = undefined
    this._arm(nowMono)
  }

  private _arm(nowMono: Mono): void {
    this._startedAt = nowMono
    this._after(0, 'ready')
    for (const at of this._early) this._after(at, 'early')
    const lastEarly = this._early.length > 0 ? (this._early[this._early.length - 1] as number) : 0
    this._intervalHandle = this._timers.setTimer(() => {
      this._promised = undefined
      this._rearmInterval()
      this._fire('interval', true)
    }, lastEarly + this._intervalMs)
    this._intervalAt = this._now() + lastEarly + this._intervalMs
    this._handles.push(this._intervalHandle)
  }

  /**
   * Report bytes added to the flush buffer. Crossing the threshold seals, but
   * on a zero-delay timer, never inside the caller: a record and the raw frame
   * that describes it are written as a synchronous pair ({@link RecordSink.raw}:
   * "MUST be preceded by its describing JSON record in the same body"), so a
   * seal firing inside `noteBytes` could split the pair across two POSTs and
   * leave the raw frame unreadable.
   */
  noteBytes(n: number): void {
    if (!this._started || this._stopped || !(n > 0)) return
    this._bytes += n
    if (this._bytes >= this._threshold) this.due()
  }

  /**
   * Seal as a crossed threshold does: on a zero-delay timer, restarting the
   * interval. For a caller that weighs the buffer some other way.
   */
  due(): void {
    if (!this._started || this._stopped || this._byteHandle !== undefined) return
    this._byteHandle = this._timers.setTimer(() => {
      this._byteHandle = undefined
      // "every 60 s **or** every 32 KB accumulated, whichever comes first" —
      // a byte seal restarts the interval, or a session at the threshold would
      // seal twice in quick succession every minute. Restarted first, so the
      // body states the seal after it.
      this._promised = undefined
      this._rearmInterval()
      this._fire('bytes', true)
    }, 0)
  }

  /**
   * Run `seal`, a byte seal of the caller's own: a body it makes restarts the
   * interval and states the seal one interval on, as a body {@link due} seals
   * does. Returns what `seal` returns.
   */
  restart<T>(seal: () => T | null): T | null {
    if (!this._started || this._stopped) return seal()
    this._restarting = true
    let out: T | null
    try {
      out = seal()
    } finally {
      this._restarting = false
    }
    if (out !== null) this.sealed()
    return out
  }

  /**
   * The caller sealed on its own account: count from zero and restart the
   * interval, as after a seal of the schedule's. A byte seal still queued
   * would seal only what arrived since, as a body of its own, so it is dropped.
   */
  sealed(): void {
    if (!this._started || this._stopped) return
    if (this._byteHandle !== undefined) {
      this._timers.clearTimer(this._byteHandle)
      this._byteHandle = undefined
    }
    this._bytes = 0
    this._rearmInterval()
  }

  /**
   * Seal every `ms` for the next `forMs`, then go back to the configured
   * interval. Asked again, it holds until the later end; asked for a different
   * interval, it starts over on it. Never longer than the configured interval.
   */
  shorten(ms: number, forMs: number): void {
    if (!this._started || this._stopped || !(ms > 0) || !(forMs > 0)) return
    const next = Math.min(ms, this._intervalMs)
    if (this._shortHandle !== undefined) this._timers.clearTimer(this._shortHandle)
    this._shortHandle = this._timers.setTimer(() => {
      this._shortHandle = undefined
      this._shortMs = undefined
      this._rearmInterval()
    }, forMs)
    if (next === this._shortMs) return
    this._shortMs = next
    this._rearmInterval()
  }

  /** The seal interval in force, ms. */
  get sealMs(): number {
    return this._shortMs ?? this._intervalMs
  }

  /** Idempotent. After this nothing fires, including timers already queued. */
  stop(): void {
    this._stopped = true
    for (const h of this._handles) this._timers.clearTimer(h)
    this._handles = []
    this._earlyAt.clear()
    this._intervalAt = undefined
    if (this._shortHandle !== undefined) {
      this._timers.clearTimer(this._shortHandle)
      this._shortHandle = undefined
    }
    if (this._byteHandle !== undefined) {
      this._timers.clearTimer(this._byteHandle)
      this._byteHandle = undefined
    }
    this._intervalHandle = undefined
  }

  private _after(ms: number, reason: SealReason): void {
    const h = this._timers.setTimer(() => {
      this._earlyAt.delete(h)
      this._promised = undefined
      this._fire(reason)
    }, ms)
    this._earlyAt.set(h, this._now() + ms)
    this._handles.push(h)
  }

  /** Arm the interval seal for one interval after `from`, never past a stated seal. */
  private _rearmInterval(from?: Mono): void {
    if (this._stopped) return
    if (this._intervalHandle !== undefined) {
      this._timers.clearTimer(this._intervalHandle)
      this._handles = this._handles.filter((h) => h !== this._intervalHandle)
    }
    const now = this._now()
    const interval = this._shortMs ?? this._intervalMs
    let at = (from ?? now) + interval
    let ms = from === undefined ? interval : at - now
    const p = this._promised
    // A re-arm at the promised time itself, as a watch lapsing then, still seals then.
    if (p !== undefined && p >= now && p < at) {
      at = p
      ms = p - now
    }
    this._intervalHandle = this._timers.setTimer(
      () => {
        // The promised seal is this one: the next is stated by its body.
        this._promised = undefined
        this._rearmInterval()
        this._fire('interval', true)
      },
      Math.max(0, ms),
    )
    this._intervalAt = at
    this._handles.push(this._intervalHandle)
  }

  private _fire(reason: SealReason, restarts = false): void {
    if (this._stopped) return
    // Every seal empties the buffer, so the byte budget restarts whatever the
    // reason was.
    this._bytes = 0
    this._restarting = restarts
    try {
      this._onFlush(reason)
    } catch (err) {
      this._onError?.(err)
    } finally {
      this._restarting = false
    }
  }
}
