/**
 * The page's runtime: the only part of the collector that numbers, seals,
 * stores, uploads or ends anything.
 *
 * It observes the page's own transports through a {@link RealmObserver}, takes
 * the frames, runs and marks linked workers forward, and turns them into one
 * stream of bodies for the page's emitter: numbered in memory, across the
 * page's sessions, keyed at the seal, kept in an outbox until ingest answers,
 * and copied to IndexedDB so a body the page could not send is sent by the
 * next page load on the origin.
 *
 * Rules every method below keeps:
 *
 *  - **Nothing throws into the page.** Every failure goes to
 *    `CollectorConfig.onInternalError`.
 *  - **A sealed body leaves the outbox only on an answer**: a 2xx, or a 4xx
 *    ingest will repeat forever. Anything else is retried — on the next seal,
 *    on `online`, and on a backoff capped at 60 s.
 *  - **The instance ends once**, with an `end` record in a body marked
 *    `final`, whose `seq` the record names.
 */

import { MQ1006 } from '../codes.js'
import type { DraftSet } from '../draft/index.js'
import { gzipSupported, sha256Hex } from '../envelope/index.js'
import {
  BEACON_MAX_BYTES,
  type Chunk,
  type ChunkDestination,
  type ChunkStore,
  ClockSync,
  compress,
  DIRECTIVE_ELEVATE_MAX_LEVEL,
  DIRECTIVE_ELEVATE_MAX_SPAN_MS,
  DIRECTIVE_FLUSH_MAX_MS,
  DIRECTIVE_FLUSH_MAX_SPAN_MS,
  DIRECTIVE_FLUSH_MIN_MS,
  DIRECTIVE_HOLD_MAX_SPAN_MS,
  deadlineSignal,
  Emitter,
  FlushQueue,
  FlushSchedule,
  type LockManagerLike,
  type Packer,
  ReleasePacer,
  sendTail,
  Uploader,
} from '../flush/index.js'
import type { TriggerEvent } from '../recorder/index.js'
import type { CustomMetrics } from '../rollup/index.js'
import { RunRecorder } from '../rollup/runs.js'
import type { TransportHook } from '../transport/index.js'
import type {
  AppClockReading,
  ClockAnchor,
  ClockSource,
  ContextUpdate,
  DetailLevel,
  EndCounters,
  EndRecord,
  EnvelopeRecord,
  EscalateOptions,
  Identity,
  IdentRecord,
  LifeRecord,
  LinkRecord,
  Mono,
  ResolvedConfig,
  SetupRecord,
  UploadOutcome,
  UsageReport,
} from '../types.js'
import { COLLECTOR_VERSION } from '../version.js'
import { addTags, type ConfigProblem, contextText, mintId, sentActorId } from './config.js'
import { levelIndex, playerStall, triggersArmed } from './defaults.js'
import type { DormantState } from './dormant.js'
import {
  baselineEscalation,
  type Escalation,
  type FeatureSet,
  type LinkOwner,
  type Observation,
  type Persistence,
  type WorkerLinks,
} from './features.js'
import type { PageMessage } from './link.js'
import { UsageMeter } from './meter.js'
import type { ConnectionState, HostSink, RealmObserver } from './realm.js'
import { forgetTabSession, peekTabSession, tabSession } from './tab-session.js'

/** Re-exported for the public API; defined in `../version.js` so the dormant
 * path can read it without pulling this module in. */
export { COLLECTOR_VERSION }

/** The part of a `MessageEvent` a link reads. */
export interface LinkEvent {
  readonly data?: unknown
  readonly ports?: readonly MessagePort[]
}

/** What a worker link accepts: a `Worker`, a `MessagePort`, or anything postMessage-shaped. */
export interface MessageTarget {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (e: LinkEvent) => void): void
  removeEventListener?(type: 'message', listener: (e: LinkEvent) => void): void
  start?(): void
}

/** Ports the runtime needs and does not create, so the suite can supply its own. */
export interface RuntimePorts {
  readonly clock?: ClockSource
  /** The page's upload clock exchanges, kept when the session begins. */
  readonly clockSync?: ClockSync
  /** The page's emitter: its numbers, connections and clock, kept when the session begins. */
  readonly emitter?: Emitter
  /** `performance.timeOrigin`: the page's clock origin, against which a worker's is rebased. */
  readonly timeOrigin?: number
  readonly fetchImpl?: typeof fetch
  readonly store?: ChunkStore | null
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (h: unknown) => void
  /** Injected so a test can drive the beacon without a DOM. */
  readonly beacon?: (url: string, data: Blob) => boolean
  /** Skip the page lifecycle listeners; the suite installs none. */
  readonly noLifecycleListeners?: boolean
  /** `navigator.locks`, or `null` for a platform without Web Locks. */
  readonly locks?: LockManagerLike | null
  /** The instance id. Injected so the suite is deterministic. */
  readonly instanceId?: string
  /**
   * Begin nothing until a `WebTransport` is constructed in the page or a
   * linked worker: until then nothing is recorded, stored or sent. The runtime
   * that records the session takes over at that moment, and {@link onSession}
   * names it.
   */
  readonly armed?: boolean | undefined
  /** Clock zero. Default: now. */
  readonly anchor?: ClockAnchor | undefined
  /**
   * Another runtime took over: the session began. Called before the
   * recording runtime starts.
   */
  readonly onSession?: ((r: CollectorRuntime) => void) | undefined
  /** The customer's metric definitions, kept when the session begins. */
  readonly custom?: CustomMetrics | undefined
  /** Features already reported missing in this page, which are not reported again. */
  readonly reported?: Set<string> | undefined
  /** `CollectorConfig.onInternalError`, which `ResolvedConfig` deliberately omits. */
  readonly onInternalError?: (err: unknown) => void
  /** `CollectorConfig.clock`, which `ResolvedConfig` omits like `onInternalError`. */
  readonly appClock?: (() => AppClockReading | null | undefined) | undefined
  /** The global whose `sessionStorage` holds the tab's id. Default `globalThis`. */
  readonly sessionStorageOf?: unknown
}

/** The backoff a failed upload waits before the outbox tries again, in ms. */
const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 60_000

/**
 * The gap after which hiding the page seals what it holds. Under it the last
 * seal is recent enough that sealing again would only add an upload.
 */
const HIDDEN_SEAL_GAP_MS = 5_000

/**
 * Raw bytes, in `upload.byteThreshold`s, a body weighed compressed may hold
 * whatever it weighs: 2 MB at the default threshold. A body is its runs
 * joined, which compresses nothing again, so this bounds memory, the frames
 * the buffer holds until they seal, and what one body inflates to. Object
 * headers, which compress about forty times over, reach the threshold gzipped
 * at around 1.3 MB, so it is the gzipped size that seals them.
 */
const PACKED_BODY_THRESHOLDS = 64

/**
 * Raw bytes of step runs, in `upload.byteThreshold`s, gzipped again as one.
 * A run gzipped on its own starts with no history: object headers gzip about
 * 35 times over in a half-threshold step and nearly 50 in eight thresholds.
 * Eight keeps the longest compression to eight thresholds and a step, 272 KB
 * at the default, which `gzip` hands the compressor a piece at a time, so no
 * one task of the page's thread compresses more than a piece of it.
 */
const PACK_MERGE_THRESHOLDS = 8

/**
 * The most bytes a packed seal stores uncompressed behind its runs, as a
 * fraction of `upload.byteThreshold`. The runs left unsealed weigh under the
 * threshold and the part not yet gzipped is kept to a step, half of it, so
 * everything a `pagehide` sends is one body under 64 KB, which the beacon
 * takes. More than this goes in a body of its own and is compressed as one.
 */
const PACK_REST_STORED = 3 / 4

/**
 * The raw cap of a buffer weighed compressed, in `upload.byteThreshold`s. The
 * pressure gate sheds droppable records at six thresholds of weight, which at
 * the least ratio a weight assumes (`PACK_MIN_RATIO`, 1/16) is 96 raw, so the
 * gate always gives way before the cap refuses a record that must not be lost.
 */
const PACKED_CAP_THRESHOLDS = 128

/** The raw cap of a buffer weighed raw, in `upload.byteThreshold`s. */
const RAW_CAP_THRESHOLDS = 8

/** How old a stored body must be before a page without Web Locks takes it as left behind. */
const SWEEP_AGE_INTERVALS = 3

const platformClock: ClockSource = { now: () => performance.now(), wall: () => Date.now() }

/** What this build of the collector carries. The same for every session in the page. */
export interface Build {
  readonly drafts: DraftSet
  /** `null` when the build imports no draft: the page observes no transport of its own. */
  readonly observation: Observation | null
  readonly features: FeatureSet
}

/** A realm's counters, for a page that observes no transport of its own. */
const NO_COUNTERS: Omit<EndCounters, 'chunksDropped'> = Object.freeze({
  ringEvicted: 0,
  ringEvictedBytes: 0,
  bucketsRefused: 0,
  parseFailures: 0,
  sampledTypes: [],
})

export class CollectorRuntime {
  readonly config: ResolvedConfig
  readonly anchor: ClockAnchor
  readonly instanceId: string
  /** Waiting for the session's first `WebTransport`; see {@link RuntimePorts.armed}. */
  private readonly _armed: boolean
  /** What holds the page's transports until this session's realm starts; `undefined` is the dormant hook's own. */
  private _dormant: DormantState | undefined

  private readonly _clock: ClockSource
  private readonly _ports: RuntimePorts
  private readonly _onError: (err: unknown) => void
  /** `null` in a build without a draft: nothing in the page is observed. */
  private readonly _hook: TransportHook | null
  private readonly _build: Build
  private readonly _persistence: Persistence | undefined
  private readonly _dest: ChunkDestination
  private readonly _locks: LockManagerLike | undefined

  private readonly _realm: RealmObserver | null
  private readonly _custom: CustomMetrics | null
  /** Customer metrics belong to no connection, so they have an engine of their own. */
  private readonly _customRollup: { tick(now: Mono): void } | null
  private readonly _queue: FlushQueue
  private readonly _schedule: FlushSchedule
  /** The buffer gzipped as it grows, while detail is raised; `null` in a build that cannot raise it. */
  private readonly _packer: Packer | null
  /** Whether the buffer's raw cap is the wide one; see {@link _cap}. */
  private _wideCap = false
  private readonly _pacer: ReleasePacer
  private readonly _uploader: Uploader
  private readonly _meter: UsageMeter
  private readonly _escalation: Escalation
  private readonly _store: ChunkStore | null
  /** Features already reported missing in this page. */
  private readonly _reported: Set<string>
  /**
   * Every record the page writes goes through here, so the instance's setup
   * record is always the first frame of its first body. A page that never
   * records anything never sends anything.
   */
  private readonly _sink: HostSink
  /** Aborted at teardown: ends any upload still in flight. */
  private readonly _life = new AbortController()

  /** Sealed bodies awaiting an answer, oldest first; bodies swept from storage go first of all. */
  private _outbox: Chunk[] = []
  /** The body whose upload is under way, if any. */
  private _sending: Chunk | null = null
  /** Compression and the stored copy of each body, which a send waits for. */
  private readonly _prepared = new WeakMap<Chunk, Promise<void>>()
  /** Bodies already counted in `usage()`, so a body both beaconed and prepared counts once. */
  private readonly _metered = new WeakSet<Chunk>()
  /** The page's emitter, shared with every session in the page. */
  private readonly _emitter: Emitter
  /** Runs and marks linked workers forwarded, until the next seal. */
  private readonly _forwarded = new RunRecorder(0)
  /** A clock exchange is under way. */
  private _probing = false
  private _pumping: Promise<void> | null = null
  private _urgent = false
  private _wake: (() => void) | undefined
  private _retryHandle: unknown
  private _retryDelay = 0
  private _lastSealMono: Mono
  private _forwardRefused = 0

  /** The page's workers, shared with every session in the page; `null` until one is linked. */
  private _links: WorkerLinks | null = null
  /** What `ids()` and connections opened from now on carry. `setContext()` changes it. */
  private readonly _context: {
    actorId: string
    contentId: string
    tags: Readonly<Record<string, string>>
  }

  private _setupSent = false
  private _ended = false
  /** `end()` under way: the one promise every call returns. */
  private _ending: Promise<void> | null = null
  /** An overrun is waiting for the probes' last forwards before it ends the instance. */
  private _overran = false
  /** The probes' last forwards, asked for once. */
  private _lastAsk: Promise<void> | null = null
  private _discarded = false
  private _releaseLock: () => void = () => {}
  private _intervalHandle: unknown
  /** The timer closing the interval early on its object runs. */
  private _runsTickHandle: unknown
  /** The one-shot timer landing the post-event timeout on time. See `_scheduleWindowClose`. */
  private _windowHandle: unknown
  private _listeners: [string, (e: unknown) => void, boolean][] = []
  private _frozenAt: Mono | undefined
  /** How far an unload got; see `_unload`. */
  private _unloadStep: 0 | 1 | 2 | 3 | 4 | 5 = 0
  /** Set while the page goes away: a change of detail then seals for the beacon. */
  private _beaconing = false
  private _endBody: Chunk | null = null
  /** Bodies handed to the platform at `pagehide`, so a resumed unload sends each once. */
  private readonly _beaconed = new Set<Chunk>()
  private _probeOverrun: Pick<EndCounters, 'overrunAt' | 'overrunSignal'> | undefined

  constructor(
    config: ResolvedConfig,
    hook: TransportHook | null,
    build: Build,
    ports: RuntimePorts = {},
  ) {
    this.config = config
    this._ports = ports
    this._hook = hook
    this._build = build
    this._persistence = build.features.persistence?.persistence
    this._reported = ports.reported ?? new Set()
    this._context = {
      actorId: config.context.actorId,
      contentId: config.context.contentId,
      tags: config.context.tags,
    }
    this._clock = ports.clock ?? platformClock
    this._onError = (err: unknown): void => {
      try {
        ports.onInternalError?.(err)
      } catch {
        // An error handler that throws is where reporting stops.
      }
    }
    this.anchor = ports.anchor ?? this._anchorNow()
    this._armed = ports.armed === true
    this.instanceId = ports.emitter?.instanceId ?? ports.instanceId ?? mintId()
    this._emitter =
      ports.emitter ??
      new Emitter(this.instanceId, this._clock.now() * 1000, ports.clockSync ?? new ClockSync())
    if (ports.emitter === undefined) this._emitter.clock.measure(() => this._clock.now())
    this._lastSealMono = this._clock.now()
    this._dest = { endpoint: config.endpoint, keyHash: sha256Hex(config.apiKey) }
    this._locks =
      ports.locks === null ? undefined : (ports.locks ?? this._persistence?.platformLocks())

    this._meter = new UsageMeter(this._clock)
    this._store = ports.store ?? null

    this._queue = new FlushQueue({
      sessionId: config.sessionId,
      ss: () => {
        const tab = this._emitter.tab
        return tab !== undefined && tab.id === config.sessionId ? tab.ss : undefined
      },
      emitter: this._emitter,
      clock: this._clock,
      level: () => this._escalation.level,
      sealMs: () => this._schedule.sealMs,
      nextSeal: (throughMs) => this._schedule.promiseNext(throughMs),
      droppedRecords: () => this._emitter.droppedRecords + this._dropped(),
      maxPendingBytes: () => this._cap(),
      onInternalError: this._onError,
      full: () => {
        if (this._sealQueued() !== null) void this._drain()
      },
      appClock: () => this._appOffset(),
      timing: () => {
        const own = config.upload.timing
        return this._emitter.directedTiming === 'group' ? 'group' : own
      },
    })
    this._schedule = new FlushSchedule({
      onFlush: () => this._sealNow(true),
      byteThreshold: config.upload.byteThreshold,
      earlyFlushesMs: config.upload.earlyFlushesMs,
      intervalMs: config.upload.intervalMs,
      now: () => this._clock.now(),
      ...(ports.setTimer !== undefined && ports.clearTimer !== undefined
        ? { timers: { setTimer: ports.setTimer, clearTimer: ports.clearTimer } }
        : {}),
      onInternalError: this._onError,
    })
    this._packer =
      build.features.escalation?.packer({
        queue: this._queue,
        step: config.upload.byteThreshold / 2,
        merge: PACK_MERGE_THRESHOLDS * config.upload.byteThreshold,
        target: config.upload.byteThreshold,
        maxRaw: PACKED_BODY_THRESHOLDS * config.upload.byteThreshold,
        timers: { setTimer: (fn, ms) => this._timer(fn, ms), clearTimer: (h) => this._cancel(h) },
        enabled: gzipSupported(),
        onBody: () => {
          if (this._ended || !this._packs() || this._sealPacked() === null) return
          this._schedule.sealed()
          void this._drain()
        },
        onFailed: (err) => {
          this._onError(err)
          // Weighed raw from here on, as at baseline.
          this._schedule.noteBytes(this._queue.pendingBytes)
        },
      }) ?? null
    const queue = this._queue
    const weigh = (): number => this._weigh()
    // Before its session begins a runtime records nothing at all.
    this._sink = {
      json: (r: EnvelopeRecord, text?: string): void => {
        if (this._discarded || this._armed) return
        this._ensureSetup()
        queue.json(r, text)
      },
      raw: (b: Uint8Array): void => {
        if (!this._discarded && !this._armed) queue.raw(b)
      },
      get pendingBytes(): number {
        return weigh()
      },
    }

    const observation = build.observation
    this._realm =
      observation === null || hook === null
        ? null
        : observation.realm({
            realm: 'page',
            config,
            hook,
            drafts: build.drafts,
            originMono: this.anchor.originMono,
            monoBase: 0,
            ordinal: (id) => this._emitter.connOf(id),
            ordinalDone: (id) => this._emitter.connDone(id),
            clock: this._clock,
            recorder: build.features.flightRecorder,
            host: {
              sink: this._sink,
              onConn: (c, draft, relay) => this._emitter.noteConn(c, draft, relay),
              onConnGone: (c) => this._emitter.noteConnClosed(c),
              onFlowsFull: () => this._sealNow(false),
              clockCheck: () => this._clockCheck(),
              level: () => this._escalation.level,
              onTrigger: (e: TriggerEvent) => this._escalation.onTrigger(e.kind, e.atMono, e.key),
              onConnReady: () => {
                if (build.features.flightRecorder === undefined) this._triggersUnrunnable()
                this._schedule.ready(this._clock.now())
              },
              onConnClosed: () => this._sealNow(false),
              onOverrun: () => this._overrun(),
              onPressure: (p) => this._pacer.notePressure(p),
              onBytes: (n) => this._buffered(n),
              flush: () => this._sealNow(false),
              dumpRoom: () => this._dumpRoom(),
              onError: this._onError,
            },
          })

    const grow = (): void => this._runsStep()
    if (this._realm !== null) this._realm.runs.onGrow = grow
    this._forwarded.onGrow = grow
    const metrics = build.features.customMetrics
    this._custom = ports.custom ?? metrics?.create((m) => this._onError(new Error(m))) ?? null
    this._customRollup =
      metrics === undefined || this._custom === null
        ? null
        : metrics.rollup({
            intervalMs: config.metrics.intervalMs,
            clock: this._clock,
            sink: this._sink,
            originMono: this.anchor.originMono,
            custom: this._custom,
          })

    const escalation = build.features.escalation
    const ring = this._realm?.ring ?? null
    this._escalation =
      escalation === undefined
        ? baselineEscalation(() => this._missing('escalation'))
        : escalation.create({
            configured: config.detail,
            ceilingMinutes: config.budget.elevatedMinutes,
            windowMs: config.flightRecorder.windowMs,
            meter: this._meter,
            clock: this._clock,
            anchor: this.anchor,
            sink: this._sink,
            // The "ring filling" close condition. The ring is only written to
            // while the recorder is armed, so on a session with no triggers
            // configured — the default — this never advances and never closes
            // anything.
            ...(ring !== null
              ? { ring: { capacityBytes: ring.maxBytes, evictedBytes: () => ring.evictedBytes } }
              : {}),
            onWindowOpen: (deadline) => this._scheduleWindowClose(deadline),
            onLevelChanging: () => this._levelChanging(),
            onLevelChange: () => {
              this._broadcastLevel()
              this._levelChanged()
            },
            onCapChange: () => this._broadcastLevel(),
          })
    this._restoreHold()

    this._uploader = new Uploader({
      endpoint: config.endpoint,
      apiKey: config.apiKey,
      maxAttempts: config.upload.maxAttempts,
      // `fetch` has no timeout, so without this one blackholed request is
      // pending for the life of the page, and the outbox behind it with it.
      timeoutMs: config.upload.timeoutMs,
      clock: this._clock,
      clockSync: this._emitter.clock,
      ...(ports.fetchImpl !== undefined ? { fetchImpl: ports.fetchImpl } : {}),
      onInternalError: this._onError,
      onTiming: (t) => {
        this._emitter.directedTiming = t
      },
    })
    this._pacer = new ReleasePacer({
      // The pacer shapes only the DELAY between releases; it can never seal
      // less often. The ceiling is one flush interval, so a fully congested
      // session still releases roughly as often as it seals.
      minIntervalMs: 0,
      maxIntervalMs: config.upload.intervalMs,
    })
  }

  /* ── startup ──────────────────────────────────────────────────────────── */

  start(): void {
    if (this._armed) {
      this._arm()
      return
    }
    this._begin()
    void this._sweep()
  }

  private _begin(): void {
    this._releaseLock =
      this._persistence?.hold(this._locks, this.instanceId, this._onError) ?? (() => {})
    // A restored hold lowers a configured raise before anything is recorded at it.
    if (this._escalation.capped) this._escalation.tick(this._clock.now())
    this._realm?.start(this._dormant)
    this._dormant = undefined
    if (this._emitter.clock.latest() === undefined) this._probeClock()
    this._schedule.start(this._clock.now())
    this._startInterval()
    this._installLifecycle()
  }

  /**
   * Wait for a `WebTransport` in the page. Its construction begins the
   * session there and then, with clock zero at that moment, inside the
   * constructor's call: the runtime that records it is the hook's observer
   * before the constructor returns. One made before this runtime started,
   * still held by the dormant hook, begins it at once.
   */
  private _arm(): void {
    this._installLifecycle()
    const observation = this._build.observation
    if (this._hook === null || observation === null || !this._hook.installed) return
    const hook = this._hook
    const begin = (from?: DormantState): void => {
      if (from !== undefined) this._dormant = from
      try {
        this._beginNow()
      } catch (err) {
        this._onError(err)
      }
    }
    const s = this._dormant
    if (s !== undefined) {
      s.onOpen = begin
      if (observation.pending(s)) begin()
    } else if (observation.pending()) begin()
    else this._dormant = observation.arm(hook, begin)
  }

  /** Begin the session this runtime was waiting for, in a runtime that records it. */
  private _beginNow(): void {
    if (this._ended) return
    const e = this._emitter
    let over: Pick<ResolvedConfig, 'sessionId'> | undefined
    if (e.tab === undefined && !e.tabFixed) {
      // The id this load showed until now is written when storage holds none.
      const sessionId = this.config.sessionId
      e.tab = tabSession(this._ports.sessionStorageOf ?? globalThis, () => sessionId)
      over = { sessionId: e.tab.id }
    }
    e.tabFixed = true
    this._handOver(this._withContext(over), this.instanceId, { anchor: this._anchorNow() })
  }

  /** This runtime's config with the context as it stands, which the recording one starts from. */
  private _withContext(over?: Pick<ResolvedConfig, 'sessionId'>): ResolvedConfig {
    return Object.freeze({
      ...this.config,
      ...over,
      context: Object.freeze({ ...this.config.context, ...this._context }),
    })
  }

  private _anchorNow(): ClockAnchor {
    return { originMono: this._clock.now(), originWall: this._clock.wall() }
  }

  /* ── the public verbs ─────────────────────────────────────────────────── */

  ids(): Identity {
    const ctx = this._context
    return {
      sessionId: this.config.sessionId,
      instanceId: this.instanceId,
      ...(ctx.actorId !== '' ? { actorId: ctx.actorId } : {}),
      ...(ctx.contentId !== '' ? { contentId: ctx.contentId } : {}),
    }
  }

  /** The connection id of a `WebTransport` this page created. */
  connectionIdOf(transport: unknown): string | undefined {
    return this._build.observation?.connectionIdOf(transport)
  }

  /** Every connection seen in this page and its linked workers, open ones first. */
  connections(): ConnectionState[] {
    const all = [...(this._realm?.connections() ?? []), ...(this._links?.connections() ?? [])]
    return [...all.filter((c) => c.state !== 'closed'), ...all.filter((c) => c.state === 'closed')]
  }

  usage(): UsageReport {
    return this._meter.report()
  }

  get ended(): boolean {
    return this._ended
  }

  /**
   * Before the session begins there is nothing to capture, and the call is
   * dropped. With `dump`, the page's recorder and each linked probe's fire as
   * `player`, after the raise, so each dump carries the raised level.
   */
  escalate(level: DetailLevel, reason?: string, opts?: EscalateOptions): void {
    if (this._ended || this._armed) return
    this._escalation.escalate(level, reason)
    if (opts?.dump !== true) return
    const stall = playerStall(opts.stall)
    this._realm?.player(stall)
    this._broadcast(stall === undefined ? { t: 'dump' } : { t: 'dump', stall })
  }

  /**
   * The incident is over. Closes the open capture window.
   *
   * Harmless when none is open, because this is called from the customer's own
   * error handling and will be called for incidents that never escalated.
   */
  resolve(reason?: string): void {
    if (this._ended || this._armed) return
    this._escalation.resolve(reason)
  }

  annotate(name: string, data: unknown, connectionId?: string): void {
    if (this._ended || this._realm?.halted === true) return
    this._sink.json({
      t: 'note',
      ts: this._relNow(),
      lvl: this._escalation.level,
      name: String(name),
      ...(connectionId !== undefined ? { conn: String(connectionId) } : {}),
      data,
    })
  }

  /**
   * Context for connections opened from now on, in this page and its linked
   * workers. `ids()` carries it at once, and an `ident` record says from when.
   * Tags add to the session's; an empty string clears a field.
   */
  setContext(ctx: ContextUpdate): void {
    if (this._ended) return
    const c = this._context
    const record: { -readonly [K in keyof IdentRecord]: IdentRecord[K] } = {
      t: 'ident',
      v: 1,
      at_us: Math.floor(this._clock.now() * 1000),
    }
    const report = (p: ConfigProblem): void => this._report(p)
    const contentId = contextText(ctx.contentId, 'contentId', report)
    if (contentId !== undefined) {
      c.contentId = contentId
      this._realm?.setContentId(contentId)
      this._broadcast({ t: 'context', contentId })
      record.content = contentId
    }
    const actorId =
      typeof ctx.actorId === 'string'
        ? contextText(sentActorId(ctx.actorId, this.config), 'actorId', report)
        : undefined
    if (actorId !== undefined) {
      c.actorId = actorId
      record.actor = actorId
    }
    if (ctx.tags !== undefined) {
      const { merged, accepted } = addTags(c.tags, ctx.tags, report)
      c.tags = merged
      if (Object.keys(accepted).length > 0) record.tags = accepted
    }
    if (record.content !== undefined || record.actor !== undefined || record.tags !== undefined) {
      this._sink.json(record)
    }
  }

  /** `CollectorConfig.clock` as an offset from this page's monotonic clock, read now. */
  private _appOffset(): { oUs: number; eUs: number; atUs: number } | undefined {
    const read = this._ports.appClock
    if (read === undefined) return undefined
    let r: AppClockReading | null | undefined
    try {
      r = read()
    } catch (err) {
      this._onError(err)
      return undefined
    }
    const atUs = Math.floor(this._clock.now() * 1000)
    if (r == null || !Number.isFinite(r.nowMs) || !Number.isFinite(r.errorMs) || r.errorMs < 0) {
      return undefined
    }
    const oUs = Math.floor(r.nowMs * 1000) - atUs
    const eUs = Math.ceil(r.errorMs * 1000)
    if (!Number.isSafeInteger(oUs) || !Number.isSafeInteger(eUs)) return undefined
    return { oUs, eUs, atUs }
  }

  /** A rejected argument, in the form `init()` reports a rejected option. */
  private _report(p: ConfigProblem): void {
    this._onError(new Error(`${p.code}: ${p.key}${p.got === undefined ? '' : ` ${p.got}`}`))
  }

  defineMetric(name: string, d: Parameters<CustomMetrics['defineMetric']>[1]): void {
    if (this._custom === null) this._missing('customMetrics')
    else this._custom.defineMetric(name, d)
  }

  observe(name: string, value: number, labels?: Record<string, string>): void {
    if (this._armed) return
    if (this._custom === null) this._missing('customMetrics')
    else if (labels === undefined) this._custom.observe(name, value)
    else this._custom.observe(name, value, labels)
  }

  /**
   * Seal everything recorded so far and send it. Resolves when ingest has
   * answered or `upload.drainDeadlineMs` has passed, with anything unsent
   * still queued and stored for retry. Ends nothing.
   */
  async flush(): Promise<void> {
    if (this._ended) return
    this._broadcast({ t: 'forward' })
    this._tick()
    this._seal()
    await this._drainUrgent()
  }

  /**
   * End this instance: take each linked worker's last forward, report its
   * open connections closed, write `end{app}`, send everything, and restore
   * the patched global. Before the session begins there is nothing of it to
   * end, only earlier page loads' bodies to send. `upload.drainDeadlineMs`
   * bounds the wait for the workers and the drain together, and the workers
   * get at most half of it. Every call returns the same promise.
   */
  end(): Promise<void> {
    this._ending ??= this._end()
    return this._ending
  }

  private async _end(): Promise<void> {
    // Torn down already, by `discard()` or an unload: nothing is left to do.
    if (this._life.signal.aborted) return
    const deadline = this.config.upload.drainDeadlineMs
    let drainMs = deadline
    try {
      // An overrun may have ended the instance already; what it left unsent
      // still drains, and the teardown still runs.
      if (this._armed && !this._ended) {
        this._ended = true
        this._broadcast({ t: 'unlinked' })
      } else if (!this._ended) {
        this._realm?.detach()
        const asked = this._askLast()
        if (asked !== null) {
          const started = this._clock.now()
          await asked
          // At least 1: a deadline of 0 is no deadline at all.
          drainMs = Math.max(1, Math.round(deadline - (this._clock.now() - started)))
        }
        // An overrun may have ended the instance meanwhile.
        if (!this._ended) {
          this._finish(this._overran ? 'overrun' : 'app')
          this._seal(true)
        }
      }
      await this._drainUrgent(drainMs)
      // Whatever is still unsent keeps its stored copy for the next page load.
      await Promise.all(this._outbox.map((c) => this._prepared.get(c)))
    } finally {
      this._teardown()
      this._store?.close()
    }
  }

  /**
   * Drop everything unsent, stored copies included, and tear down.
   * **Transmits nothing**, from the first line on.
   */
  async discard(): Promise<void> {
    if (this._discarded) return
    this._discarded = true
    this._ended = true
    const storage = this._ports.sessionStorageOf ?? globalThis
    // Not begun, this load holds its own id; the tab's earlier loads are under the stored one.
    const sessionId = this._emitter.tabFixed
      ? this.config.sessionId
      : (peekTabSession(storage) ?? this.config.sessionId)
    this._realm?.detach()
    const unsent = this._outbox
    this._outbox = []
    this._teardown()
    if (this._store !== null) {
      try {
        // The outbox can hold bodies of earlier page loads; consent covers
        // those too. Their stored copies may
        // still be being written, so each is deleted once it is.
        await Promise.all(unsent.map((c) => this._prepared.get(c)))
        for (const c of unsent) await this._store.delete(c.idempotencyKey)
        await this._store.clearSession(sessionId)
      } catch (err) {
        this._onError(err)
      }
      this._store.close()
    }
    forgetTabSession(sessionId, storage)
  }

  /** At the session's begin, hand what this waiting runtime holds to the one that records. */
  private _handOver(
    next: ResolvedConfig,
    instanceId: string,
    ports: Pick<RuntimePorts, 'anchor'>,
  ): CollectorRuntime {
    const runtime = new CollectorRuntime(next, this._hook, this._build, {
      ...this._ports,
      instanceId,
      armed: false,
      anchor: undefined,
      custom: this._custom ?? undefined,
      reported: this._reported,
      emitter: this._emitter,
      ...ports,
    })
    // The links go on with the recording runtime, and their count with them.
    this._emitter.noteDroppedRecords(this._dropped() - (this._links?.dropped() ?? 0))
    // The tags so far, `setContext()`'s included, go on with it.
    runtime._context.tags = this._context.tags
    runtime._dormant = this._dormant
    this._dormant = undefined
    // Ingest's hold is the page's: the recording runtime is held from its
    // start, store or none. Both runtimes share the clock.
    const held = this._escalation.holdUntil
    const kept = runtime._escalation.holdUntil
    if (held !== undefined && (kept === undefined || held > kept)) runtime._escalation.hold(held)
    const outbox = this._outbox
    const links = this._links
    this._outbox = []
    this._links = null
    this._teardown({ keepHook: true })
    this._ports.onSession?.(runtime)
    runtime._adopt(this, outbox, links)
    return runtime
  }

  /** Take over what {@link _handOver} hands on, and start. */
  private _adopt(
    from: CollectorRuntime,
    outbox: readonly Chunk[],
    links: WorkerLinks | null,
  ): void {
    for (const c of outbox) {
      const prepared = from._prepared.get(c)
      if (prepared !== undefined) this._prepared.set(c, prepared)
      if (from._metered.has(c)) this._metered.add(c)
    }
    this._outbox = [...outbox, ...this._outbox]
    this._begin()
    void this._sweep()
    if (links !== null) {
      this._links = links
      links.adopt(this._owner)
    }
    if (this._outbox.length > 0) void this._drain()
  }

  /* ── worker links ─────────────────────────────────────────────────────── */

  /**
   * Answer `target`'s hello, and report the link either way. `hello` is one
   * the target sent before this runtime was running, heard on its behalf.
   */
  linkWorker(target: MessageTarget, hello?: LinkEvent): void {
    if (this._ended) return
    const workers = this._build.features.workers
    if (workers === undefined) {
      this._missing('workers')
      return
    }
    this._links ??= workers.create(
      {
        clock: this._clock,
        onError: this._onError,
        timer: (fn, ms) => this._timer(fn, ms),
        cancel: (h) => this._cancel(h),
      },
      this._owner,
    )
    this._links.link(target, hello)
  }

  /** What the links read from, and write into, this session. */
  private readonly _owner: LinkOwner = ((): LinkOwner => {
    const self = this
    return {
      get ended() {
        return self._ended
      },
      get armed() {
        return self._armed
      },
      get config() {
        return self.config
      },
      get instanceId() {
        return self.instanceId
      },
      get level() {
        return self._escalation.level
      },
      get capped() {
        return self._escalation.capped
      },
      context: () => ({ ...self.config.context, ...self._context }),
      base: (origin) =>
        (self._ports.timeOrigin ?? performance.timeOrigin) + self.anchor.originMono - origin,
      monoBase: (origin) => (self._ports.timeOrigin ?? performance.timeOrigin) - origin,
      begin: () => self._beginNow(),
      writeLink: (id, ev) => self._writeLink(id, ev),
      append: (frames, n, cs) => {
        // Forwards can arrive faster than the byte seal they schedule runs:
        // what the buffer cannot take on top of what it holds, it takes once
        // that is sealed.
        let taken = self._queue.append(frames, n, cs)
        if (!taken && self._queue.frameCount > 0) {
          if (self._seal() !== null) void self._drain()
          taken = self._queue.append(frames, n, cs)
        }
        if (taken) self._buffered(frames.byteLength)
        else self._forwardRefused += n
      },
      absorbRuns: (t) => {
        self._forwarded.absorb(t)
        self._emitter.noteDroppedObjects(t.dropped ?? 0)
      },
      noteConns: (open, gone) => {
        for (const k of open) self._emitter.noteConn(k.c, k.draft, k.relay)
        for (const c of gone) self._emitter.noteConnClosed(c)
      },
      ensureSetup: () => self._ensureSetup(),
      clockBreak: () => {
        // The page's own baseline moves past the break too, so it is raised once.
        self._emitter.clock.check(self._clock.wall(), self._clock.now())
        self._clockBreak()
      },
      connReady: () => self._schedule.ready(self._clock.now()),
      sealNow: () => self._sealNow(false),
      connClosed: () => self._sealNow(false),
      annotate: (name, data, conn) => self.annotate(name, data, conn),
      observe: (name, value, labels) => self.observe(name, value, labels),
      escalate: (level, reason) => self.escalate(level, reason),
      resolve: (reason) => self.resolve(reason),
      trigger: (kind, at, key) => {
        self._escalation.onTrigger(kind, at + self.anchor.originMono, key)
        // Answered whether the window opened or not: a probe that raised
        // ahead of a refusal has nothing else to bring it back down.
        self._broadcastLevel()
      },
      recorderMissing: () => self._triggersUnrunnable(),
      overrun: (at, signal) => self._overrun({ overrunAt: at, overrunSignal: signal }),
      json: (r) => self._sink.json(r),
      relNow: () => self._relNow(),
      nowUs: () => Math.floor(self._clock.now() * 1000),
      room: () => self._probeRoom(),
    }
  })()

  /**
   * Buffer the runs and marks since the last time: the page realm's and what
   * linked workers forwarded. At a seal a run still open is taken `open` and
   * continued; with `hold`, between seals, it stays open.
   */
  private _writeFacts(hold = false): void {
    if (this._discarded || this._armed) return
    const own = this._realm?.takeRuns(hold)
    const forwarded = this._forwarded.take(hold)
    if (own !== undefined) this._emitter.noteDroppedObjects(own.dropped)
    let before = this._queue.pendingBytes
    // A body lists at most so many tracks and connections: past them, what
    // is buffered is sealed first.
    const full = (): void => {
      const n = this._queue.pendingBytes - before
      if (n > 0) this._buffered(n)
      if (this._sealQueued() !== null) void this._drain()
      before = this._queue.pendingBytes
    }
    try {
      if (own !== undefined) this._queue.writeFacts(own, full)
      this._queue.writeFacts(forwarded, full)
    } catch (err) {
      this._onError(err)
    }
    const n = this._queue.pendingBytes - before
    if (n > 0) this._buffered(n)
  }

  /**
   * A chunk was captured: wall and mono read together now, never the chunk's
   * own time, which a replayed chunk carries from earlier. A clock break seals
   * what came before it under the old epoch, then raises the epoch and probes
   * for a new sample.
   */
  private _clockCheck(): void {
    if (this._emitter.clock.check(this._clock.wall(), this._clock.now())) this._clockBreak()
  }

  private _clockBreak(): void {
    if (this._ended) return
    this._sealNow(false)
    this._emitter.clock.raise()
    this._probeClock()
  }

  /** One clock exchange, so the epoch has a sample before its first body. */
  private _probeClock(): void {
    if (this._probing || this._ended || this._armed) return
    this._probing = true
    void this._uploader.probe(this.instanceId, this._life.signal).finally(() => {
      this._probing = false
    })
  }

  private _broadcast(m: PageMessage): void {
    this._links?.broadcast(m)
  }

  private _broadcastLevel(): void {
    const e = this._escalation
    this._broadcast({ t: 'level', level: e.level, ...(e.capped ? { capped: true as const } : {}) })
  }

  private _writeLink(link: string, ev: LinkRecord['ev']): void {
    this._sink.json({
      t: 'link',
      ts: this._relNow(),
      lvl: this._escalation.level,
      link,
      ev,
    })
  }

  /** A call that needs a feature this build does not carry. Reported once per feature. */
  private _missing(feature: string): void {
    if (this._reported.has(feature)) return
    this._reported.add(feature)
    this._onError(new Error(`${MQ1006}: ${feature}`))
  }

  /**
   * A `WebTransport` is observed where no flight recorder runs, so the
   * configured triggers cannot run on it. Reported once, and only from here
   * when the page links workers: without them, `init()` already reported it.
   */
  private _triggersUnrunnable(): void {
    if (!triggersArmed(this.config.flightRecorder.triggers)) return
    if (this._build.features.workers === undefined) return
    if (this._reported.has('flightRecorder.triggers')) return
    this._reported.add('flightRecorder.triggers')
    this._onError(new Error(`${MQ1006}: flightRecorder.triggers flightRecorder`))
  }

  /* ── records ──────────────────────────────────────────────────────────── */

  private _ensureSetup(): void {
    if (this._setupSent) return
    this._setupSent = true
    const ctx = this.config.context
    const c = this._context
    const record: SetupRecord = {
      t: 'setup',
      ts: this._relNow(),
      lvl: this._escalation.level,
      anchor: this.anchor,
      identity: { sessionId: this.config.sessionId, instanceId: this.instanceId },
      idSource: 'minted',
      collectorVersion: COLLECTOR_VERSION,
    }
    this._queue.json(record)
    // The session's identity: every field it has.
    const ident: IdentRecord = {
      t: 'ident',
      v: 1,
      at_us: Math.floor(this._clock.now() * 1000),
      ...(c.actorId !== '' ? { actor: c.actorId } : {}),
      ...(c.contentId !== '' ? { content: c.contentId } : {}),
      ...(ctx.environment !== '' ? { env: ctx.environment } : {}),
      ...(ctx.release !== '' ? { release: ctx.release } : {}),
      ...(Object.keys(c.tags).length > 0 ? { tags: c.tags } : {}),
    }
    this._queue.json(ident)
  }

  private _writeLife(ev: LifeRecord['ev'], gapMs?: number): void {
    this._sink.json({
      t: 'life',
      ts: this._relNow(),
      lvl: this._escalation.level,
      ev,
      ...(gapMs !== undefined ? { gapMs } : {}),
    })
  }

  /**
   * Stop recording and write the instance's last records: open connections
   * closed, the open rollup intervals, the `end` record. The caller seals
   * them as the final body.
   *
   * What was already buffered is sealed first, so the final body holds only
   * these few records and can never be refused by the buffer's cap: the `end`
   * record is the one that must not be lost.
   */
  private _finish(reason: EndRecord['reason']): void {
    this._ended = true
    const now = this._clock.now()
    this._realm?.detach()
    this._schedule.stop()
    this._escalation.close()
    this._seal()
    this._packer?.clear()
    // Only a page that unloads ends its transports; otherwise their end is not known.
    const cause = reason === 'unload' ? 'page-end' : 'stopped'
    this._realm?.closeAll(cause, now)
    this._links?.closeForwarded(cause)
    this._customRollup?.tick(now)
    this._broadcast({ t: 'unlinked' })
    const record: EndRecord = {
      t: 'end',
      ts: this._relNow(),
      lvl: this._escalation.level,
      reason,
      // The `end` record rides in the next body, so that body's number is the last.
      finalSeq: this._queue.nextSeq,
      counters: {
        ...(this._realm?.counters() ?? NO_COUNTERS),
        ...this._probeOverrun,
        chunksDropped: this._dropped(),
      },
    }
    this._sink.json(record)
  }

  /** Records dropped on the device so far, in this page and its probes. */
  private _dropped(): number {
    return (
      this._queue.droppedRecords +
      (this._realm?.droppedRecords ?? 0) +
      this._forwardRefused +
      (this._links?.dropped() ?? 0)
    )
  }

  /**
   * The control plane outran the collector, in this page or in a probe. Stop
   * collecting rather than degrade: "a short honest record plus an explicit
   * 'I stopped here' is defensible; a long one silently missing control
   * messages is worse than nothing, because it will be trusted." The bodies
   * already sealed still go out.
   *
   * A probe's overrun arrives with where and why, which only its own realm
   * knows; the page's own is already on its realm's counters.
   */
  private _overrun(probe?: Pick<EndCounters, 'overrunAt' | 'overrunSignal'>): void {
    if (this._ended || this._overran) return
    this._overran = true
    this._probeOverrun = probe
    const end = (): void => {
      if (this._ended) return
      this._finish('overrun')
      this._seal(true)
      void this._drain()
    }
    this._realm?.detach()
    const asked = this._askLast()
    if (asked === null) end()
    else void asked.then(end)
  }

  /**
   * Each linked probe's last forward, within half of `upload.drainDeadlineMs`
   * so the drain keeps the rest; `null` with none to ask.
   */
  private _askLast(): Promise<void> | null {
    if (this._lastAsk === null) {
      const ms = Math.ceil(this.config.upload.drainDeadlineMs / 2)
      const asked = this._links?.lastForwards(ms) ?? null
      if (asked === null) return null
      this._lastAsk = asked
    }
    return this._lastAsk
  }

  /* ── the interval ─────────────────────────────────────────────────────── */

  private _startInterval(): void {
    const ms = this.config.metrics.intervalMs
    const run = (): void => {
      if (this._ended) return
      try {
        this._tick()
      } catch (err) {
        this._onError(err)
      }
      this._intervalHandle = this._timer(run, ms)
    }
    this._intervalHandle = this._timer(run, ms)
  }

  /**
   * Whether the object runs not yet written, the page's and its workers',
   * reach half the threshold: the most the part not yet gzipped may hold.
   */
  private _runsOver(): boolean {
    const pending = (this._realm?.runs.pendingRunBytes ?? 0) + this._forwarded.pendingRunBytes
    return pending >= this.config.upload.byteThreshold / 2
  }

  /**
   * Close the interval early, so the runs are written and packed with the
   * rest. On a timer: a tick between a record and its raw frame would split
   * the pair across two bodies.
   */
  private _runsStep(): void {
    if (this._runsTickHandle !== undefined || this._ended || this._armed || !this._runsOver()) {
      return
    }
    this._runsTickHandle = this._timer(() => {
      this._runsTickHandle = undefined
      if (this._ended || !this._runsOver()) return
      try {
        this._close(this._clock.now())
        // The close holds open runs back; if they alone still reach it, take them open too.
        if (this._runsOver()) this._writeFacts()
      } catch (err) {
        this._onError(err)
      }
    }, 0)
  }

  private _tick(): void {
    const now = this._clock.now()
    this._close(now)
    this._escalation.tick(now)
    this._pacer.notePressure({ objectsPerSec: this._realm?.objectRate ?? 0, at: now })
  }

  /** Close the rollup interval: the realm's, the custom metrics', and the facts behind them. */
  private _close(now: Mono): void {
    this._realm?.tick(now)
    this._customRollup?.tick(now)
    this._writeFacts(true)
  }

  /**
   * Land the post-event timeout on the second it is due.
   *
   * `_tick` already drives `EscalationController.tick`, but it runs on
   * `metrics.intervalMs` — 10 s by default and a customer setting — so on its
   * own it would close a 15 s window at 20 s and count five seconds nobody
   * captured toward recording minutes. One timer per opened window, cleared on the next one.
   */
  private _scheduleWindowClose(deadlineMono: Mono): void {
    this._cancel(this._windowHandle)
    const delay = Math.max(0, deadlineMono - this._clock.now())
    this._windowHandle = this._timer(() => {
      this._windowHandle = undefined
      if (this._ended) return
      try {
        this._escalation.tick(this._clock.now())
      } catch (err) {
        this._onError(err)
      }
    }, delay)
  }

  /* ── sealing ──────────────────────────────────────────────────────────── */

  /**
   * Whether the buffer is weighed by what it costs compressed. Only while
   * detail is raised: headers are what fills a buffer quickly and compress
   * well, and at baseline the threshold keeps its plain meaning.
   */
  private _packs(): boolean {
    return this._packing() !== null
  }

  /** The packer, while it weighs the buffer. */
  private _packing(): Packer | null {
    const p = this._packer
    return p !== null && !p.failed && this._escalation.level !== 'baseline' ? p : null
  }

  /**
   * The buffer's raw cap. Wide while it is weighed compressed, and after that
   * until it is back under the narrow cap: the level falls before the record
   * saying so is written and before the seal it asks for, and neither may be
   * refused for what was buffered while detail was raised.
   */
  private _cap(): number {
    const t = this.config.upload.byteThreshold
    if (this._packs()) this._wideCap = true
    else if (this._wideCap && this._queue.pendingBytes < RAW_CAP_THRESHOLDS * t) {
      this._wideCap = false
    }
    return (this._wideCap ? PACKED_CAP_THRESHOLDS : RAW_CAP_THRESHOLDS) * t
  }

  /** The buffer's weight against the threshold and the pressure gate. */
  private _weigh(): number {
    return this._packing()?.weigh() ?? this._queue.pendingBytes
  }

  /**
   * `n` bytes were buffered. Weighed compressed, the packer decides the seal.
   * Only a part not yet gzipped as large as a plain buffer's cap, which the
   * packs have not kept up with, seals here.
   */
  private _buffered(n: number): void {
    const p = this._packing()
    const t = this.config.upload.byteThreshold
    if (p === null) this._schedule.noteBytes(n)
    else if (this._queue.pendingBytes - p.packedBytes >= RAW_CAP_THRESHOLDS * t) {
      this._schedule.due()
    } else p.note()
  }

  /**
   * Detail is about to change: what was buffered seals now, at the level it
   * was captured at, so every body is at one level over its sealed interval.
   */
  private _levelChanging(): void {
    this._seal(false, this._beaconing)
  }

  /** Send what the change sealed: whoever changed detail is waiting for it. */
  private _levelChanged(): void {
    if (!this._ended && this._outbox.length > 0) void this._drain()
  }

  /**
   * The packer's runs in front of the buffer that make a body, sealed as a
   * compressed body of their own, with the frames after them left buffered,
   * or stored behind them when they are every run and no more than `restMax`
   * bytes. `null` when no run describes the front as it stands.
   */
  private _sealPacked(restMax = -1, final = false): Chunk | null {
    if (this._discarded) return null
    const packed = this._packer?.take(restMax) ?? null
    if (packed === null) return null
    let chunk: Chunk
    try {
      chunk = this._queue.sealSegment(
        packed.segment,
        { final: final && packed.rest },
        packed,
        packed.rest,
      )
    } catch (err) {
      this._onError(err)
      return null
    }
    this._admit(chunk)
    return chunk
  }

  /**
   * A seal the schedule or a connection close asked for, then send. `tick`
   * closes the open rollup intervals first; a close has already written its
   * connection's last one. A page that slept may run this first on waking, so
   * a clock break is found before anything is written.
   */
  private _sealNow(tick: boolean): void {
    if (this._ended) return
    try {
      this._clockCheck()
      if (tick) this._tick()
      if ((this._seal() ?? (tick ? this._sealIdle() : null)) !== null) void this._drain()
    } catch (err) {
      this._onError(err)
    }
  }

  /**
   * A due seal found nothing buffered: while a connection is open it still
   * makes a body, of only the batch record, at the time the last body stated.
   */
  private _sealIdle(): Chunk | null {
    if (this._discarded || this._queue.frameCount > 0 || !this._emitter.anyOpen) return null
    const chunk = this._queue.seal({ idle: true })
    if (chunk !== null) this._admit(chunk)
    return chunk
  }

  /**
   * Seal what is buffered into numbered, keyed bodies and put them in the
   * outbox, synchronously, returning the last. The packer's runs go first,
   * already compressed, with a short rest stored behind them. What is left is
   * sealed raw, compressed after on its own and stored, in bodies a plain
   * buffer could hold, so no one compression is longer than that. For the
   * `beacon`, which may send them before they are compressed, in bodies of
   * half what it takes, so each can still go.
   */
  private _seal(final = false, beacon = false): Chunk | null {
    if (this._discarded) return null
    this._writeFacts()
    return this._sealQueued(final, beacon)
  }

  /** {@link _seal} of what is buffered now, with no facts taken first. */
  private _sealQueued(final = false, beacon = false): Chunk | null {
    if (this._discarded) return null
    const t = this.config.upload.byteThreshold
    let last: Chunk | null = null
    for (;;) {
      const chunk = this._sealPacked(PACK_REST_STORED * t, final)
      if (chunk === null) break
      last = chunk
      if (this._queue.frameCount === 0) return chunk
    }
    const piece = beacon
      ? Math.min(
          RAW_CAP_THRESHOLDS * t,
          this.config.upload.beaconMaxBytes / 2,
          BEACON_MAX_BYTES / 2,
        )
      : RAW_CAP_THRESHOLDS * t
    while (this._queue.frameCount > 0) {
      let chunk: Chunk | null
      try {
        chunk = this._queue.sealFront(piece, {
          final: final && this._queue.pendingBytes <= piece,
        })
      } catch (err) {
        this._onError(err)
        return last
      }
      if (chunk === null) break
      this._admit(chunk)
      last = chunk
    }
    return last
  }

  /**
   * Into the outbox before anything else can stop this: the frames have left
   * the queue, and a body in neither place is lost.
   */
  private _admit(chunk: Chunk): void {
    this._outbox.push(chunk)
    this._lastSealMono = this._clock.now()
    this._prepared.set(chunk, this._prepare(chunk))
    this._capOutbox()
    // Less room now: a probe must not dump into what this body took.
    this._links?.tellRoom()
  }

  private async _prepare(chunk: Chunk): Promise<void> {
    try {
      await compress(chunk)
      this._noteBytes(chunk)
      if (this._store !== null && !this._discarded) await this._store.put(chunk, this._dest)
    } catch (err) {
      this._onError(err)
    }
  }

  /**
   * Keep the outbox inside the storage quota. A body pushed out of memory is
   * still sent later if a stored copy exists; without one it is lost, and the
   * gap in the emitter's record numbers says so.
   */
  private _capOutbox(): void {
    let bytes = this._outboxBytes()
    const cap = this._outboxCap()
    while (bytes > cap && this._outbox.length > 1) {
      const dropped = this._outbox.shift() as Chunk
      bytes -= dropped.bytes.byteLength
    }
  }

  private _outboxCap(): number {
    return Math.max(this.config.storage.quotaBytes, 8 * this.config.upload.byteThreshold)
  }

  private _outboxBytes(): number {
    let bytes = 0
    for (const c of this._outbox) bytes += c.bytes.byteLength
    return bytes
  }

  /**
   * What the page's own flight dumps may take: its share of what the outbox
   * can still take before {@link _capOutbox} pushes a body out, and of what
   * the store can before it evicts a copy. The page and each linked probe have
   * a share apiece, so dumps in several realms at once still fit together.
   */
  private _dumpRoom(): number {
    return this._roomShare(this._queue.pendingBytes)
  }

  /**
   * A probe's share, as {@link _dumpRoom}. The probe hears it only after a
   * forward or a seal, and in between the page's own records fill the buffer
   * up to a body before it seals, so the buffer counts as a body at least.
   */
  private _probeRoom(): number {
    return this._roomShare(Math.max(this._queue.pendingBytes, this.config.upload.byteThreshold))
  }

  /**
   * One realm's share of the room left beside `pending` buffered bytes.
   *
   * The store's copies are shared with every tab and earlier page load on the
   * origin, and a copy is the only one of a body pushed out of the outbox, so
   * dump bodies stored past its quota would evict copies nothing else holds.
   * The room is therefore also what the store has free, less the bodies in the
   * outbox it has not stored yet. A store with no quota stores nothing and
   * evicts nothing.
   */
  private _roomShare(pending: number): number {
    let room = this._outboxCap() - this._outboxBytes() - pending
    const store = this._store
    if (store !== null && store.quota > 0) {
      let unstored = 0
      for (const c of this._outbox) if (!store.has(c.idempotencyKey)) unstored += c.bytes.byteLength
      room = Math.min(room, store.quota - store.bytes - unstored - pending)
    }
    return Math.max(0, Math.floor(room / this._dumpShares()))
  }

  private _dumpShares(): number {
    return 1 + (this._links?.linked() ?? 0)
  }

  private _noteBytes(c: Chunk): void {
    if (this._metered.has(c)) return
    this._metered.add(c)
    this._meter.noteBytes(c.level, c.bytes.byteLength)
  }

  /** A body of this page load, not one of an earlier page load's swept from the store. */
  private _isOwn(c: Chunk): boolean {
    return c.instanceId === this.instanceId && c.sessionId === this.config.sessionId
  }

  /* ── release ──────────────────────────────────────────────────────────── */

  /**
   * The release loop. One at a time; a call while it runs is absorbed by it,
   * since it keeps going until the outbox is empty or an upload fails.
   */
  private _drain(): Promise<void> {
    if (this._pumping !== null) return this._pumping
    const run = this._pump().finally(() => {
      this._pumping = null
      this._urgent = false
    })
    this._pumping = run
    return run
  }

  private async _pump(): Promise<void> {
    const signal = this._life.signal
    while (this._outbox.length > 0 && !signal.aborted) {
      const chunk = this._outbox[0] as Chunk
      await this._prepared.get(chunk)
      if (!this._urgent) {
        const delay = this._pacer.nextReleaseDelayMs()
        if (delay > 0) await this._sleep(delay)
      }
      if (signal.aborted) return
      this._sending = chunk
      let outcome: UploadOutcome
      try {
        outcome = await this._uploader.send(chunk, signal, pageHidden())
      } finally {
        this._sending = null
      }
      // Addressed to the instance the body came from, by the `i` it carried.
      if (outcome.directive !== undefined && this._isOwn(chunk)) this._obey(outcome)
      if (outcome.ok || outcome.terminal) {
        this._retryDelay = 0
        const at = this._outbox.indexOf(chunk)
        if (at !== -1) this._outbox.splice(at, 1)
        if (this._store !== null) await this._store.delete(chunk.idempotencyKey)
        continue
      }
      // Kept, at the front. Spinning here would be the congestion the pacer
      // exists to avoid, so the next attempt waits for a seal, `online`, or the
      // backoff.
      this._scheduleRetry()
      return
    }
  }

  /**
   * Do what ingest asked, within bounds: a shorter seal interval while someone
   * watches the session, raised detail while a capture window covers it, and
   * detail held at baseline once the workspace's recording minutes are used up.
   * The hold is read first, so a raise in the same answer is refused. Its times
   * are the server's clock, so they are read against the server's time in the
   * same answer.
   */
  private _obey(outcome: UploadOutcome): void {
    const d = outcome.directive
    if (d === undefined || this._ended) return
    try {
      const serverNow = outcome.serverWallMs ?? this._clock.wall()
      if (d.flushMs !== undefined) {
        const ms = Math.min(DIRECTIVE_FLUSH_MAX_MS, Math.max(DIRECTIVE_FLUSH_MIN_MS, d.flushMs))
        const span = d.until === undefined ? DIRECTIVE_FLUSH_MAX_SPAN_MS : d.until - serverNow
        const forMs = Math.min(DIRECTIVE_FLUSH_MAX_SPAN_MS, span)
        if (forMs > 0) this._schedule.shorten(ms, forMs)
      }
      const h = d.hold
      if (h !== undefined) {
        const forMs = Math.min(DIRECTIVE_HOLD_MAX_SPAN_MS, h.until - serverNow)
        if (forMs > 0) {
          this._escalation.hold(this._clock.now() + forMs)
          this._store?.setHold(this._dest, this._clock.wall() + forMs)
        }
      }
      const e = d.elevate
      if (e !== undefined) {
        const forMs = Math.min(DIRECTIVE_ELEVATE_MAX_SPAN_MS, e.until - serverNow)
        const level =
          levelIndex(e.level) > levelIndex(DIRECTIVE_ELEVATE_MAX_LEVEL)
            ? DIRECTIVE_ELEVATE_MAX_LEVEL
            : e.level
        if (forMs > 0) this._escalation.remote(level, this._clock.now() + forMs, e.reason)
      }
    } catch (err) {
      this._onError(err)
    }
  }

  /**
   * Take up the hold an earlier page load or session on this origin heard for
   * the same destination, so a held workspace stays held until this session's
   * own first answer. Bounded as the directive is, against this device's clock.
   */
  private _restoreHold(): void {
    const until = this._store?.holdUntil(this._dest)
    if (until === undefined) return
    const forMs = Math.min(DIRECTIVE_HOLD_MAX_SPAN_MS, until - this._clock.wall())
    if (forMs > 0) this._escalation.hold(this._clock.now() + forMs)
  }

  /**
   * Drain now, without pacing, and resolve when the outbox is empty, an upload
   * has failed, or `ms` (`upload.drainDeadlineMs` unless given) has passed —
   * whichever is first.
   */
  private async _drainUrgent(ms = this.config.upload.drainDeadlineMs): Promise<void> {
    this._urgent = true
    this._wake?.()
    const deadline = deadlineSignal(ms)
    try {
      await new Promise<void>((resolve) => {
        deadline.signal?.addEventListener('abort', () => resolve(), { once: true })
        void this._drain().then(resolve, resolve)
      })
    } finally {
      deadline.clear()
    }
  }

  private _scheduleRetry(): void {
    if (this._retryHandle !== undefined || this._life.signal.aborted) return
    this._retryDelay = Math.min(RETRY_MAX_MS, Math.max(RETRY_FIRST_MS, this._retryDelay * 2))
    const delay = Math.round(this._retryDelay * (0.75 + Math.random() * 0.5))
    this._retryHandle = this._timer(() => {
      this._retryHandle = undefined
      void this._drain()
    }, delay)
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this._wake = resolve
      this._timer(() => resolve(), ms)
    })
  }

  private _timer(fn: () => void, ms: number): unknown {
    return (this._ports.setTimer ?? ((f: () => void, d: number) => setTimeout(f, d)))(fn, ms)
  }

  private _cancel(h: unknown): void {
    if (h !== undefined) (this._ports.clearTimer ?? ((t: unknown) => clearTimeout(t as never)))(h)
  }

  /**
   * Send what earlier page loads stored and could not send: every body bound
   * for this endpoint and key whose instance is gone, from any session. Only
   * once a session has begun: a page that never has one sends nothing.
   */
  private async _sweep(): Promise<void> {
    const store = this._store
    if (store === null) return
    try {
      const held =
        this._persistence === undefined
          ? null
          : await this._persistence.held(this._locks, this._onError)
      const cutoff = this._clock.wall() - SWEEP_AGE_INTERVALS * this.config.upload.intervalMs
      const left = store.backlog(this._dest).filter((e) => {
        if (e.instanceId === this.instanceId) return false
        return held === null ? e.createdWallMs < cutoff : !held.has(e.instanceId)
      })
      const adopted: Chunk[] = []
      for (const e of left) {
        const c = await store.get(e.key)
        if (c !== undefined) adopted.push(c)
      }
      if (adopted.length === 0 || this._discarded) return
      this._outbox = [...adopted, ...this._outbox]
      await this._drain()
    } catch (err) {
      this._onError(err)
    }
  }

  /* ── page lifecycle ───────────────────────────────────────────────────── */

  private _installLifecycle(): void {
    if (this._ports.noLifecycleListeners === true) return
    const g = globalThis as {
      addEventListener?: (t: string, f: (e: unknown) => void, capture?: boolean) => void
    }
    if (typeof g.addEventListener !== 'function') return
    // Closing a tab in Firefox cancels the page's running script, once. A
    // cancel that finds no script running stops the next one, which is the
    // first `pagehide` listener, at its first call. This one takes it: capture
    // listeners run first on the window, ahead of every non-capture one, the
    // page's own included. A cancel that lands later is caught by the second
    // `pagehide` listener below.
    const absorb = (): void => {}
    this._listeners.push(['pagehide', absorb, true])
    g.addEventListener('pagehide', absorb, true)
    const on = (type: string, f: (e: unknown) => void): void => {
      const guarded = (e: unknown): void => {
        try {
          f(e)
        } catch (err) {
          this._onError(err)
        }
      }
      this._listeners.push([type, guarded, false])
      g.addEventListener?.(type, guarded)
    }
    const pagehide = (e: unknown): void =>
      this._pagehide((e as { persisted?: boolean }).persisted === true)
    on('pagehide', pagehide)
    // The same work again, resumed where a cancelled first run stopped; a no-op
    // after a run that finished.
    on('pagehide', pagehide)
    on('pageshow', (e) => {
      if ((e as { persisted?: boolean }).persisted === true) this._pageshow()
    })
    on('visibilitychange', () => this._visibility())
    on('freeze', () => this._freeze())
    on('online', () => {
      void this._drain()
    })
  }

  /** The page is frozen: nothing runs until it resumes, so what it holds is sealed now. */
  private _freeze(): void {
    if (this._ended || this._armed) return
    this._tick()
    if (this._seal(false, true) !== null) void this._drain()
  }

  private _visibility(): void {
    if (this._ended || this._armed) return
    if (!pageHidden()) {
      this._writeLife('visible')
      return
    }
    this._writeLife('hidden')
    this._broadcast({ t: 'forward' })
    // A mobile browser may kill a hidden page with no further event, so what
    // it holds leaves now — unless it sealed a moment ago.
    if (this._clock.now() - this._lastSealMono < HIDDEN_SEAL_GAP_MS) return
    this._tick()
    this._seal(false, true)
    void this._drainUrgent()
  }

  /**
   * The page is going away, or into the back/forward cache.
   *
   * Synchronous throughout: the page may not survive a single `await`. On a
   * real unload the `end` record is sealed as its own small body and beaconed
   * first, so the one record that says how the instance ended is the likeliest
   * to fit the browser's shared beacon quota; then the bodies with no stored
   * copy, then the rest. Each is also stored under the same key, so one the
   * browser refuses is sent by the next page load that begins a session, and
   * one it takes twice dedupes.
   *
   * A persisted `pagehide` is a page entering the back/forward cache, which may
   * be restored: the tail goes, marked `frozen`, and the instance carries on.
   */
  private _pagehide(persisted: boolean): void {
    // Waiting for a session, a page holds only earlier page loads' bodies.
    if (this._armed) {
      if (this._ended) return
      this._beaconOutbox([])
      if (persisted) this._beaconed.clear()
      return
    }
    if (persisted) {
      if (this._ended || this._frozenAt !== undefined) return
      this._frozenAt = this._clock.now()
      this._beaconing = true
      try {
        this._tick()
        this._writeLife('frozen')
        this._escalation.unload()
        this._seal(false, true)
        this._beaconOutbox([])
        this._beaconed.clear()
      } finally {
        this._beaconing = false
      }
      return
    }
    if (this._ended && this._unloadStep === 0) return
    this._unload()
  }

  /**
   * End the instance and send everything, in steps a second call resumes.
   *
   * Firefox can stop a `pagehide` listener at any call, so each step is marked
   * done only once it is, and the second listener picks up from the first
   * unfinished one. A step cut short repeats: at worst a record or a body goes
   * twice, which ingest dedupes, rather than not at all.
   */
  private _unload(): void {
    this._beaconing = true
    if (this._unloadStep === 0) {
      this._tick()
      this._escalation.unload()
      this._seal(false, true)
      this._unloadStep = 1
    }
    if (this._unloadStep === 1) {
      this._finish('unload')
      this._unloadStep = 2
    }
    if (this._unloadStep === 2) {
      this._endBody = this._seal(true)
      this._unloadStep = 3
    }
    if (this._unloadStep === 3) {
      // A seal that failed left the `end` record buffered; one more try.
      this._endBody ??= this._seal(true)
      this._beaconOutbox(this._endBody === null ? [] : [this._endBody])
      this._unloadStep = 4
    }
    if (this._unloadStep === 4) {
      this._teardown()
      this._unloadStep = 5
    }
  }

  private _pageshow(): void {
    const at = this._frozenAt
    if (at === undefined || this._ended) return
    this._frozenAt = undefined
    this._writeLife('resumed', Math.round(this._clock.now() - at))
  }

  /**
   * Beacon `first`, then every other body in the outbox: those with no stored
   * copy, then those with one, which the next page load sends anyway, each
   * newest last; the one whose upload is under way after them all, since its
   * request may already have reached ingest. Store each one.
   */
  private _beaconOutbox(first: readonly Chunk[]): void {
    const sending = this._sending
    const store = this._store
    const rest = this._outbox.filter((c) => !first.includes(c) && c !== sending)
    const unstored = rest.filter((c) => store === null || !store.has(c.idempotencyKey))
    const order = [...first, ...unstored, ...rest.filter((c) => !unstored.includes(c))]
    if (sending !== null && this._outbox.includes(sending) && !first.includes(sending)) {
      order.push(sending)
    }
    for (const chunk of order) {
      if (this._beaconed.has(chunk)) continue
      const outcome = sendTail(this.config.endpoint, chunk.bytes, {
        maxBytes: Math.min(this.config.upload.beaconMaxBytes, BEACON_MAX_BYTES),
        apiKey: this.config.apiKey,
        idempotencyKey: chunk.idempotencyKey,
        instanceId: chunk.instanceId,
        ...(this._ports.beacon !== undefined ? { beacon: this._ports.beacon } : {}),
        ...(this._ports.fetchImpl !== undefined ? { fetchImpl: this._ports.fetchImpl } : {}),
        onInternalError: this._onError,
      })
      this._beaconed.add(chunk)
      // Metered only once something took it: ingest, the actual meter, never
      // sees a body nothing accepted.
      if (outcome !== false) this._noteBytes(chunk)
      if (store !== null) {
        // A write to IndexedDB started now may never commit: `localStorage` is kept at once.
        store.stash(chunk, this._dest)
        void store.put(chunk, this._dest)
      }
    }
  }

  /* ── teardown ─────────────────────────────────────────────────────────── */

  /**
   * Stop every timer and listener, end uploads in flight, release the locks,
   * and restore the global, unless the runtime that takes over the session
   * keeps the hook.
   */
  private _teardown(opts: { keepHook?: boolean } = {}): void {
    this._ended = true
    this._realm?.detach()
    this._schedule.stop()
    this._packer?.clear()
    this._life.abort()
    this._wake?.()
    for (const h of [
      this._intervalHandle,
      this._runsTickHandle,
      this._windowHandle,
      this._retryHandle,
    ]) {
      this._cancel(h)
    }
    this._links?.teardown()
    this._intervalHandle = undefined
    this._runsTickHandle = undefined
    this._windowHandle = undefined
    this._retryHandle = undefined
    const g = globalThis as {
      removeEventListener?: (t: string, f: (e: unknown) => void, capture?: boolean) => void
    }
    for (const [type, f, capture] of this._listeners) g.removeEventListener?.(type, f, capture)
    this._listeners = []
    this._releaseLock()
    this._realm?.clear()
    if (opts.keepHook === true) return
    try {
      this._hook?.uninstall()
    } catch (err) {
      this._onError(err)
    }
  }

  private _relNow(): Mono {
    return this._clock.now() - this.anchor.originMono
  }
}

/** Whether the page is hidden. `false` where there is no document. */
function pageHidden(): boolean {
  const d = (globalThis as { document?: { visibilityState?: string } }).document
  return d?.visibilityState === 'hidden'
}
