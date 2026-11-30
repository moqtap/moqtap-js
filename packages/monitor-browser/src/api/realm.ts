/**
 * What one realm observes: the page, or a worker linked to it.
 *
 * A realm owns the transport hook's observer, one counting decoder and one
 * rollup per connection, and, in a build that carries it, the flight
 * recorder with its ring and triggers. It turns
 * what it sees into records and writes them into its host's sink. It seals,
 * stores and uploads nothing: in the page the host is the runtime that does
 * those, and in a worker the host is the probe that forwards the frames to the
 * page.
 *
 * Three rules govern everything below.
 *
 * **1. The seam is a bounded enqueue and nothing else.** `types.ts` states the
 * contract: "every method runs synchronously on the page's own data path —
 * `onStreamData` fires *before* the page's write reaches the transport". So the
 * observer methods here copy, count and return: no `await`, no compression, no
 * storage call, and no timer started on that thread of control.
 *
 * **2. Nothing throws into the page.** Every observer method is wrapped, and
 * every failure goes to the host's error handler.
 *
 * **3. The overrun policy is a state, not a degradation.** Control frames and
 * the connection records are **non-droppable**; per-object detail is
 * droppable. When even the non-droppable set cannot be kept up with, the realm
 * stops observing and tells its host, which ends the instance.
 */

import { StreamDispatcher, TrackKeys } from '../decode/index.js'
import {
  type DraftSet,
  degradedReasonOf,
  draftNumberOfVersion,
  draftOfVersion,
  LEGACY_PROTOCOL,
  readSetupFrame,
  resolveDraft,
} from '../draft/index.js'
import type { TriggerEvent } from '../recorder/index.js'
import type { RingEntry } from '../ring/index.js'
import { RollupEngine } from '../rollup/index.js'
import { RunRecorder, type Taken } from '../rollup/runs.js'
import type { TransportHook } from '../transport/index.js'
import {
  type BucketKey,
  bucketKeyWire,
  type ClockSource,
  type ConnCloseCause,
  type ConnCloseRecord,
  type ConnOpenRecord,
  type ConnOptions,
  type ControlFrameEvent,
  type DatagramChunk,
  type DetailLevel,
  type Direction,
  type DraftAdapter,
  type EndCounters,
  type EnvelopeRecord,
  type ExchangeKind,
  type FlightRecord,
  type InterceptedSession,
  type MarkSample,
  type Mono,
  type ObjectHeaderFields,
  type ObjectSample,
  type ParseFailureReason,
  type PlayerStall,
  type PressureSample,
  type Realm,
  type RecordSink,
  type RecordType,
  type ResolvedConfig,
  type Role,
  type SessionCloseInfo,
  type StreamChunk,
  type StreamHeaderSample,
  type SupportedDraft,
  type TrackLiveness,
  type TransportObserver,
  type WebTransportOptionsInfo,
  type WriterPressure,
} from '../types.js'
import { levelIndex, triggersArmed } from './defaults.js'
import { DORMANT_DATAGRAM_STREAM_ID, type DormantState, drainDormant } from './dormant.js'
import { type EarlyConnection, halfOf } from './early.js'
import type { FlightRecorderFeature, RealmRecorder, Ring } from './features.js'
import { relayOf } from './relay.js'

/**
 * The droppable set, and the whole of it.
 *
 * "**Never sample a non-droppable type.** Under pressure, sample only the
 * droppable ones, and record exactly which." A dropped record must not change
 * the meaning of one that survives:
 *
 *  - `ctrl` is **non-droppable**: the control plane is what ingest reparses to
 *    recover every track name, namespace and status the client deliberately does
 *    not ship. A rollup row whose binding message was dropped is a row
 *    ingest cannot name.
 *  - `conn-open`, `conn-close`, `setup`, `end`, `link`, `life` and `escalation`
 *    are **non-droppable**: a handful per connection or per instance, and each
 *    one explains every record around it.
 *  - `rollup` is **non-droppable**: already O(1) per interval, and its counters
 *    are cumulative, so a dropped one is a hole in a total rather than a missing
 *    sample.
 *  - `hdr`, `flight` and `note` are **droppable**: per-object detail and
 *    customer annotations, each of which is one of many.
 */
const DROPPABLE: ReadonlySet<RecordType> = new Set<RecordType>(['hdr', 'flight', 'note'])

/** Whether a record of type `t` may be dropped under pressure. */
export const droppable = (t: RecordType): boolean => DROPPABLE.has(t)

/**
 * How many send streams may hold ack state at once.
 *
 * A closed stream's entry is dropped as soon as its final reading lands, so
 * this only bounds the pathological case: a stream aborted between its last
 * probe and a reading that never comes. Closed entries are swept first, and
 * insertion order makes the sweep the oldest ones.
 */
const MAX_ACK_STREAMS = 256

/**
 * What a body adds around the frames it seals: the preamble and the batch
 * record, whose list of lost bodies runs to 256 sequence numbers.
 */
export const BODY_OVERHEAD_BYTES = 4 * 1024

/** From this level an `hdr` record carries the payload size. */
const SIZES = levelIndex('headers+sizes')

/** Written beside {@link hdrJson}'s text: a sink reads only a record's `t` and `c`, and an `hdr` has no `c`. */
const HDR = { t: 'hdr' } as EnvelopeRecord

const KEY_JSON = new WeakMap<BucketKey, string>()

/**
 * One object's `hdr` record as `JSON.stringify` writes it, `origin` the
 * realm's and `conn` the connection id's `JSON.stringify`.
 */
export function hdrJson(
  origin: Mono,
  conn: string,
  s: ObjectSample,
  lvl: DetailLevel,
  f: ObjectHeaderFields | null,
): string {
  let key = KEY_JSON.get(s.key)
  if (key === undefined) {
    key = JSON.stringify(bucketKeyWire(s.key))
    KEY_JSON.set(s.key, key)
  }
  const ts = s.at - origin
  let j = `{"t":"hdr","ts":${Number.isFinite(ts) ? ts : null},"lvl":${JSON.stringify(lvl)},"conn":${conn},"key":${key}`
  if (s.streamId !== undefined) j += `,"streamId":${s.streamId}`
  j += `,"group":"${s.groupId}","object":"${s.objectId}"`
  if (s.status !== undefined) j += `,"status":${Number(s.status)}`
  if (levelIndex(lvl) >= SIZES) j += `,"size":${s.payloadBytes}`
  if (f !== null && f.priority >= 0) j += `,"priority":${f.priority}`
  if (f !== null && f.subgroupId !== null) j += `,"subgroup":"${f.subgroupId}"`
  return `${j}}`
}

/** The `sampledTypes` entry for control bytes lost before the session attached. */
const EARLY_CONTROL = 'early-control'

/** The slice of the resolved config a realm reads. A worker gets exactly this from its page. */
export type RealmConfig = Pick<
  ResolvedConfig,
  'metrics' | 'flightRecorder' | 'limits' | 'privacy' | 'upload' | 'context'
>

/**
 * A host's buffer. `json` may be given the record's `JSON.stringify` as
 * `text`, with a record that carries only its `t` and `c`.
 */
export interface HostSink extends RecordSink {
  json(r: EnvelopeRecord, text?: string): void
  readonly pendingBytes: number
}

/** Where a realm's records go, and who it tells about what it sees. */
export interface RealmHost {
  /**
   * The buffer records are written into. `pendingBytes` drives the droppable
   * gate: what the buffer will cost to upload, which a host that compresses
   * before it forwards weighs below its raw size.
   */
  readonly sink: HostSink
  /** The detail level records are stamped with. */
  level(): DetailLevel
  /** A trigger fired. Called before the flight dump, so the dump carries the raised level. */
  onTrigger(e: TriggerEvent): void
  /** A connection's draft is known, or known to be unusable: the first upload is worth making. */
  onConnReady(): void
  /** A connection closed and its last records are written. */
  onConnClosed(): void
  /** A stream ended: `fin`, `reset` (sent or received) or `gone`. */
  onStreamEnd?(end: 'fin' | 'reset' | 'gone'): void
  /** The control plane outran the collector. The realm has already stopped observing. */
  onOverrun(atMono: Mono, signal: string): void
  /** The release pacer's input. */
  onPressure(p: PressureSample): void
  /** A byte was written to the sink: the seal schedule counts them. */
  onBytes(n: number): void
  /**
   * Send what the sink holds on now. Between the slices of a flight dump, so
   * a dump many bodies long never piles up in one buffer.
   */
  flush(): void
  /**
   * Bytes of bodies the host can still take, sealed at once, without pushing
   * out any body it already holds. A flight dump never takes more.
   */
  dumpRoom(): number
  onError(err: unknown): void
  /** A connection opened, or its draft became known: bodies list it under its ordinal. */
  onConn?(c: number, draft: SupportedDraft | null, relay: string): void
  /** The connection closed. */
  onConnGone?(c: number): void
  /** The run recorder holds as many open flows as it may: seal early. */
  onFlowsFull?(): void
  /**
   * A chunk was captured: the host checks its clock for a break. `at` is the
   * hook's stamp, read just now; absent for a chunk captured earlier.
   */
  clockCheck?(at?: Mono): void
}

export interface RealmOptions {
  readonly realm: Realm
  readonly config: RealmConfig
  readonly hook: TransportHook
  readonly drafts: DraftSet
  readonly host: RealmHost
  /** The session anchor's monotonic origin. Every `ts` this realm writes is relative to it. */
  readonly originMono: Mono
  /**
   * What to subtract from this realm's clock to read the emitter's monotonic
   * clock, the page's `performance.now()`: 0 in the page.
   */
  readonly monoBase?: Mono
  /**
   * The ordinal of the hooked session `id`: unique in the emitter, never
   * reused.
   */
  readonly ordinal?: (id: string) => number
  /** The session `id` closed: its ordinal is never asked for again. */
  readonly ordinalDone?: (id: string) => void
  readonly clock: ClockSource
  /** The flight recorder, when the build carries it. Without it the realm rings nothing. */
  readonly recorder?: FlightRecorderFeature | undefined
}

/** A connection as the page's API and the probe's snapshots report it. */
export interface ConnectionState {
  readonly id: string
  /** The connection's ordinal in the emitter. */
  readonly c: number
  readonly realm: Realm
  readonly origin: string
  readonly draft: SupportedDraft | null
  readonly contentId?: string
  readonly state: 'connecting' | 'open' | 'closed'
  readonly closeCause?: ConnCloseCause
}

/** An open connection as a worker reports it to its page with every forward. */
export interface ConnectionSnapshot {
  readonly conn: ConnectionState
  /** The capture contract's relay endpoint: origin and path. */
  readonly relay: string
  readonly counters: ConnCloseRecord['counters']
}

interface Connection {
  readonly id: string
  /** `JSON.stringify(id)`. */
  readonly idJson: string
  readonly c: number
  readonly session: InterceptedSession
  /** The `new WebTransport()` call, device µs on the runs' clock. */
  readonly openUs: number
  readonly origin: string
  /** The capture contract's relay endpoint: origin and path. */
  readonly relay: string
  readonly options: ConnOptions | undefined
  readonly contentId: string
  readonly rollup: RollupEngine
  /** The sink the decoder writes into, bound to this connection's rollup. */
  readonly sink: ForwardingSink
  keys: TrackKeys
  dispatcher: StreamDispatcher | null
  adapter: DraftAdapter | undefined
  draft: SupportedDraft | null
  protocol: string | null
  degraded: ConnOpenRecord['degraded'] | undefined
  /** When `ready` resolved, relative to the anchor; unset until it does. */
  readyTs: number | undefined
  offered: number[] | undefined
  /**
   * The offered drafts are known or no longer looked for: they came from the
   * constructor's `protocols`, the session is draft-15 or later (whose
   * CLIENT_SETUP carries no version list), or the first chunk the page wrote
   * on its control stream has been read.
   */
  offerProbed: boolean
  roles: Set<Role>
  /** The raw buffer, held until the draft is known. Bounded in bytes. */
  pending: StreamChunk[]
  pendingBytes: number
  pendingDatagrams: DatagramChunk[]
  closed: boolean
  /**
   * The session negotiated `moq-00`, or no protocol at all over WebTransport,
   * so the draft is still unknown and is being looked for in the handshake.
   *
   * Set only for the eight drafts before -15. Cleared the moment SETUP names a
   * version, or when the pre-draft buffer fills — see `_probeSetup`.
   */
  awaitingSetup: boolean
  /**
   * Stream halves already offered to the setup probe, so each is tried once.
   *
   * SETUP is the first message each side writes on the control stream, so only
   * the first chunk in each direction can carry it: a CLIENT_SETUP offering
   * several versions says nothing, and the SERVER_SETUP that does arrives on
   * the same stream. Without this the probe would re-run on every buffered
   * chunk of a stream it has already declined.
   */
  probedStreams: Set<string>
  /**
   * Halves that began before this realm attached and cannot be decoded from
   * the middle: object streams, and control streams the dormant buffer cut
   * short. Their remainder is counted, not decoded.
   */
  skip: Set<string>
  /**
   * Per send stream: the last `bytesAcknowledged` seen, and the track to credit
   * it to once resolved.
   *
   * The QUIC stat is **cumulative for the life of the stream** while
   * `RollupTrackWire.ackedBytes` is a per-interval sum, so the difference is
   * taken here rather than in the bucket: the stat is per *stream* and a track
   * spans many streams.
   *
   * The track is **cached rather than looked up on arrival**, because the final
   * reading arrives after the stream is gone. `writer.close()` calls `onDone`
   * synchronously — `onStreamClose` here — and only then probes `getStats()`,
   * whose promise resolves a microtask later, by which point the dispatcher has
   * dropped the decoder that knew the track. For a stream carrying one subgroup
   * that closing probe is often the *only* one, so resolving late would lose the
   * metric, not merely a tail.
   */
  ackedByStream: Map<number, SendStreamAcks>
  /** Receive streams reset, by code, until they close. */
  resets: Map<number, number>
  /** Streams that failed rather than ended. */
  errored: Set<number>
}

export interface SendStreamAcks {
  /** Cumulative, as the stat itself is. */
  last: number
  /** Resolved while the stream still had a decoder; `null` until then. */
  key: BucketKey | null
  /** The stream has closed; the next reading is its last. */
  closed: boolean
}

export type ConnectionSink = RecordSink & {
  onObject(s: ObjectSample): void
  onMark(m: MarkSample): void
  onPayload(streamId: number, at: Mono): void
  onControlFrame(e: ControlFrameEvent): void
  onParseFailure(k: BucketKey | null, r: ParseFailureReason): void
  onStreamHeader(h: StreamHeaderSample): void
  onUngrouped(): void
  observeControlLatency(k: ExchangeKind, ms: number): void
  markShared(k: BucketKey): void
}

/** A connection's sink as its decoder holds it: retargeted when a later realm takes the decoder over. */
export type ForwardingSink = ConnectionSink & { to: ConnectionSink }

function forwarding(to: ConnectionSink): ForwardingSink {
  const f: ForwardingSink = {
    to,
    json: (r) => f.to.json(r),
    raw: (b) => f.to.raw(b),
    onObject: (s) => f.to.onObject(s),
    onMark: (m) => f.to.onMark(m),
    onPayload: (id, at) => f.to.onPayload(id, at),
    onControlFrame: (e) => f.to.onControlFrame(e),
    onParseFailure: (k, r) => f.to.onParseFailure(k, r),
    onStreamHeader: (h) => f.to.onStreamHeader(h),
    onUngrouped: () => f.to.onUngrouped(),
    observeControlLatency: (k, ms) => f.to.observeControlLatency(k, ms),
    markShared: (k) => f.to.markShared(k),
  }
  return f
}

/**
 * Scheme, host and port of a transport URL. A path or a query can carry a
 * token, so neither ever leaves the device.
 */
export function originOf(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)/i.exec(url)
  if (m === null) return ''
  // Userinfo can carry credentials too.
  return (m[1] as string).replace(/\/\/[^@/]*@/, '//')
}

/** The options a connection reports: everything the hook kept but the offered protocols. */
function connOptionsOf(o: WebTransportOptionsInfo | undefined): ConnOptions | undefined {
  if (o === undefined) return undefined
  const { protocols: _offered, ...rest } = o
  return Object.keys(rest).length > 0 ? rest : undefined
}

/**
 * Distinct draft numbers, in the order offered, or `undefined` for none.
 */
function offeredOf<T>(
  items: readonly T[],
  draftOf: (x: T) => number | undefined,
): number[] | undefined {
  const out: number[] = []
  for (const x of items) {
    const d = draftOf(x)
    if (d !== undefined && !out.includes(d)) out.push(d)
  }
  return out.length > 0 ? out : undefined
}

/**
 * The draft an offered protocol names. Read by pattern, unlike the exact table
 * that picks a parser: this only reports, and a draft this build cannot parse
 * is worth reporting. `moq-00` names no single draft and adds nothing.
 */
function draftOfOffered(p: string): number | undefined {
  const m = /^moqt-(\d{1,3})$/.exec(p)
  return m === null ? undefined : Number(m[1])
}

export class RealmObserver {
  private readonly _o: RealmOptions
  private readonly _host: RealmHost
  private readonly _origin: Mono
  private readonly _recorder: RealmRecorder | null = null
  private readonly _connections = new Map<string, Connection>()
  /** Closed connections, for `connections()` and the counters on `end`. */
  private readonly _closed: ConnectionState[] = []

  /** Drafts the dormant hook read off SETUP frames that crossed before this realm started. */
  private _dormantSetupDrafts: ReadonlyMap<string, SupportedDraft> = new Map()
  private _contentId: string
  private _halted = false
  /** This realm is the hook's observer. */
  private _live = false
  private _skipRaw = false
  private _ctrlWindowStart = 0
  private _ctrlInWindow = 0
  private _objWindowStart = 0
  private _objectsInWindow = 0
  private _objectRate = 0
  private _droppedRecords = 0
  private _sampledTypes = new Set<string>()
  private _transportsRefused = 0
  /** Counters of connections that have closed, so the instance total survives them. */
  private _closedParseFailures = 0
  private _closedBucketsRefused = 0
  private _overrunAt: Mono | undefined
  private _overrunSignal: string | undefined
  /** A closing connection's last interval is being written; it passes the halt gate. */
  private _closing = false
  private readonly _runs: RunRecorder
  /** Early control chunks are being replayed: their bytes were counted already. */
  private _adopting = false
  private readonly _ordinal: (id: string) => number

  constructor(o: RealmOptions) {
    this._o = o
    this._host = o.host
    this._origin = o.originMono
    this._contentId = o.config.context.contentId
    this._runs = new RunRecorder(o.monoBase ?? 0)
    this._runs.onFull = () => this._host.onFlowsFull?.()
    let next = 0
    this._ordinal = o.ordinal ?? (() => next++)
    const f = o.recorder
    if (f !== undefined) {
      this._recorder = f.create(
        {
          config: o.config.flightRecorder,
          sink: this._sink,
          dump: (slices) => this._writeDump(slices),
          // A slice is a body's worth, so it fits every buffer and body cap
          // an ordinary seal does.
          sliceBytes: o.config.upload.byteThreshold,
          adapter: (e) => this._dumped(e)?.adapter,
          keys: (e) => this._dumped(e)?.keys,
          conn: (e) => this._dumped(e)?.id ?? '',
          level: () => this._host.level(),
          originMono: this._origin,
          medianFor: (k) => this._rollupOwning(k)?.medianFor(k),
          medianSamplesFor: (k) => this._rollupOwning(k)?.medianSamplesFor(k) ?? 0,
          liveness: (k) => this._trackLiveness(k),
          // A window with no dump behind it spends recording minutes on
          // nothing, so none opens unless the connection the track belongs to
          // can be re-parsed.
          canFire: (k) =>
            !this._halted &&
            (k === undefined ? this._dumpable().length > 0 : this._owner(k)?.adapter !== undefined),
          onFire: (e) => this._onTriggerFired(e),
          onError: (err) => this._host.onError(err),
        },
        f.ring(this._depthBytes(f)),
      )
    }
  }

  /** The ring's bounds, for the escalation controller's "ring filled" close condition. */
  get ring(): Ring | null {
    return this._recorder?.ring ?? null
  }

  get halted(): boolean {
    return this._halted
  }

  /** Records refused by the droppable gate or the pre-draft buffer cap. */
  get droppedRecords(): number {
    return this._droppedRecords
  }

  /**
   * The runs and marks since the last take, and the arrivals since then that
   * no run could hold. With `hold`, stream runs still open stay open.
   */
  takeRuns(hold = false): Taken & { readonly dropped: number } {
    const t = this._runs.take(hold)
    const dropped = this._runs.droppedObjects
    this._runs.droppedObjects = 0
    return { ...t, dropped }
  }

  /** The realm's run recorder, whose pending runs the host closes the interval on. */
  get runs(): RunRecorder {
    return this._runs
  }

  /**
   * The pacer's pressure signal: objects counted in the latest completed
   * one-second window, each window opened by the first object after the last
   * one closed. Unchanged while no object arrives, so silence never reads as
   * a collapsed rate.
   */
  get objectRate(): number {
    return this._objectRate
  }

  /** Every connection this realm has seen, open ones first. */
  connections(): ConnectionState[] {
    const open: ConnectionState[] = []
    for (const c of this._connections.values()) open.push(this._stateOf(c))
    return [...open, ...this._closed]
  }

  /**
   * The application reported a stall: dump every open connection, as trigger
   * kind `player`, unless the cooldown or `triggers.player` says no.
   */
  player(stall?: PlayerStall): void {
    if (this._halted || !this._live) return
    this._recorder?.player(this._o.clock.now(), stall)
  }

  /** Context for connections opened from now on. */
  setContentId(contentId: string): void {
    this._contentId = contentId
  }

  /**
   * Take over from the dormant hook, or from the buffer `from` that held this
   * realm's transports since its last session, and start observing.
   *
   * Order matters. The dormant ring's pre-key bytes are moved into this
   * realm's own ring before the observer goes live, so no byte arrives at a
   * dispatcher before the ring it may be replayed from is populated.
   */
  start(from?: DormantState): void {
    const dormant = drainDormant(from)
    this._dormantSetupDrafts = dormant.setupDrafts
    if (this._armed() && dormant.entries.length > 0) {
      // Dormant bytes mean this realm has already opened a WebTransport, so the
      // ring is wanted now. Otherwise it waits for `onSessionOpen`: a page
      // that only links workers never opens one and must not hold the memory.
      this._recorder?.ring.reserve()
      this._adoptDormantRing(dormant.entries)
    }
    this._recorder?.arm(this._o.config.flightRecorder.triggers)
    // `setObserver` replays every session that was already open, `onSessionOpen`
    // first and then the negotiated protocol — which is the ordinary case on a
    // page that connects at load and calls `init()` after its own bootstrap.
    this._o.hook.setObserver(this._guarded())
    this._live = true
    // Synchronously after, so the held control plane reaches each decoder
    // before any live byte can.
    this._adoptEarly(dormant.early)
    // Attempts that ended before this realm started: opened, readied if they
    // got that far, and closed, at the times they did.
    for (const c of dormant.closed) {
      const id = c.session.id
      this.onSessionOpen(c.session)
      if (c.protocol !== undefined) this.onSessionProtocol(id, c.protocol, c.readyAt)
      this.onSessionClose(id, c.reason, c.at, c.info)
    }
  }

  /**
   * Close the open rollup interval of every connection, and run the triggers.
   * The host calls this on `metrics.intervalMs` and before every seal.
   */
  tick(now: Mono): void {
    for (const c of this._connections.values()) c.rollup.tick(now)
    this._recorder?.tick(now)
  }

  /** Every open connection with its open rollup interval, which stays open. */
  snapshots(): ConnectionSnapshot[] {
    const out: ConnectionSnapshot[] = []
    for (const c of this._connections.values()) {
      out.push({
        conn: this._stateOf(c),
        relay: c.relay,
        counters: {
          parseFailures: c.rollup.parseFailures,
          bucketsRefused: c.rollup.bucketsRefused,
        },
      })
    }
    return out
  }

  /**
   * Counters over the realm's whole life, closed connections included, for the
   * `end` record.
   */
  counters(): Omit<EndCounters, 'chunksDropped'> {
    let parseFailures = this._closedParseFailures
    let bucketsRefused = this._closedBucketsRefused + this._transportsRefused
    for (const c of this._connections.values()) {
      parseFailures += c.rollup.parseFailures
      bucketsRefused += c.rollup.bucketsRefused
    }
    return {
      ringEvicted: this._recorder?.ring.evicted ?? 0,
      ringEvictedBytes: this._recorder?.ring.evictedBytes ?? 0,
      bucketsRefused,
      parseFailures,
      sampledTypes: [...this._sampledTypes],
      ...(this._overrunAt !== undefined ? { overrunAt: this._overrunAt - this._origin } : {}),
      ...(this._overrunSignal !== undefined ? { overrunSignal: this._overrunSignal } : {}),
    }
  }

  /**
   * Stop observing. Synchronous. Writes nothing; {@link closeAll} is what
   * reports the connections that were still open.
   */
  detach(): void {
    this._halted = true
    // Once, and only by a realm that started.
    if (this._live) {
      this._live = false
      try {
        this._o.hook.setObserver(null)
      } catch (err) {
        this._host.onError(err)
      }
    }
    this._recorder?.disarm()
  }

  /**
   * Report every open connection closed with `cause`, its last rollup
   * interval first. Written past the halt gate: these are the records that say
   * why the connection's data stops.
   */
  closeAll(cause: 'page-end' | 'stopped', now: Mono): void {
    const info = cause === 'stopped' ? null : { cause }
    for (const c of [...this._connections.values()]) this._close(c, now, info)
  }

  /** Release memory. After this the realm is inert. */
  clear(): void {
    this._recorder?.ring.clear()
    this._connections.clear()
  }

  /* ── TransportObserver — every method runs on the page's data path ────── */

  onSessionOpen(s: InterceptedSession): void {
    if (this._halted) return
    // The ring claims its memory with the realm's first transport and nowhere
    // else. At the default depth that is 32 MiB, and every `_ring.push` site is
    // behind `_armed()`, so a realm with no trigger or no transport never
    // writes to it. A session opens before its first chunk, which keeps the
    // allocation off the data path. Ahead of the cap: a refused transport's
    // bytes are still ringed.
    if (this._armed()) this._recorder?.ring.reserve()
    if (this._connections.size >= this._o.config.limits.maxConcurrentTransports) {
      // "Cap concurrent transports at 8: real clients are genuinely
      // bounded there, so the cap only ever fires on something wrong." Counted,
      // never silent (rule 2). Cumulative is deliberately uncapped.
      this._transportsRefused += 1
      return
    }
    const config = this._o.config
    const offered = offeredOf(s.options?.protocols ?? [], draftOfOffered)
    const keys = new TrackKeys({ maxBuckets: config.metrics.maxTracks })
    const ordinal = this._ordinal(s.id)
    const rollup = new RollupEngine({
      intervalMs: config.metrics.intervalMs,
      maxBuckets: config.metrics.maxTracks,
      clock: this._o.clock,
      sink: this._sink,
      originMono: this._origin,
      conn: s.id,
      c: ordinal,
      monoBase: this._o.monoBase ?? 0,
      requestOf: (k) => (c.keys as TrackKeys).requestFor(k),
    })
    const sink = forwarding(undefined as unknown as ConnectionSink)
    const c: Connection = {
      id: s.id,
      idJson: JSON.stringify(s.id),
      c: ordinal,
      session: s,
      openUs: this._us(s.anchor.originMono),
      origin: originOf(s.url),
      relay: relayOf(s.url),
      options: connOptionsOf(s.options),
      contentId: this._contentId,
      rollup,
      sink,
      keys,
      dispatcher: null,
      adapter: undefined,
      draft: null,
      protocol: null,
      degraded: undefined,
      readyTs: undefined,
      offered,
      offerProbed: offered !== undefined,
      roles: new Set(),
      pending: [],
      pendingBytes: 0,
      pendingDatagrams: [],
      closed: false,
      awaitingSetup: false,
      probedStreams: new Set(),
      skip: new Set(),
      ackedByStream: new Map(),
      resets: new Map(),
      errored: new Set(),
    }
    sink.to = this._connectionSink(() => c, rollup)
    this._connections.set(s.id, c)
    this._host.onConn?.(c.c, c.draft, c.relay)
    // Stamped with the transport's own construction time, which precedes this
    // realm's start for a session replayed from the dormant hook.
    this._writeConnOpen(c)
  }

  /** `ready` resolved. Every path below sends the connection record again, with `readyTs`. */
  onSessionProtocol(sessionId: string, protocol: string, at?: Mono): void {
    const c = this._connections.get(sessionId)
    if (c === undefined || c.dispatcher !== null) return
    c.readyTs = (at ?? this._o.clock.now()) - this._origin
    c.protocol = protocol === '' ? null : protocol
    if (protocol === LEGACY_PROTOCOL || protocol === '') {
      // Drafts before -15 negotiate `moq-00` over QUIC and nothing over
      // WebTransport, so the version comes from SETUP: read by the dormant hook
      // if the handshake preceded `init()`, else by `_probeSetup`.
      const known = this._dormantSetupDrafts.get(sessionId)
      if (known !== undefined) {
        this._attachDraft(c, LEGACY_PROTOCOL, known)
        return
      }
      c.awaitingSetup = true
      this._writeConnOpen(c)
      return
    }
    c.offerProbed = true
    this._attachDraft(c, protocol)
  }

  onSessionClose(sessionId: string, _reason: string, at: Mono, info?: SessionCloseInfo): void {
    const c = this._connections.get(sessionId)
    if (c === undefined) return
    // A page that slept may learn of the close first: a clock break is found
    // before the close's records are written.
    this._host.clockCheck?.()
    // A pre-15 connection that closes before SETUP named its version carries
    // no `degraded`: nothing showed the version to be one this build can't read.
    this._close(c, at, info ?? { cause: 'closed' })
    this._host.onConnClosed()
  }

  onStreamData(c: StreamChunk): void {
    if (this._halted) return
    this._host.clockCheck?.(this._adopting ? undefined : c.at)
    // Control bytes are deliberately NOT ringed: a token would sit in memory
    // for the life of the session.
    //
    // The replay skips every control entry it finds (`recorder/replay.ts`) and
    // baseline already ships every control frame's exact bytes through the
    // framer, so a ringed copy would have no consumer. And a chunk arriving here
    // is not frame-aligned, so masking it here would mean a second
    // frame-aligned parser at the seam.
    if (this._armed() && !c.control) {
      this._recorder?.ring.pushParts(c.sessionId, c.streamId, c.direction, false, c.at, c.data)
    }
    const conn = this._connections.get(c.sessionId)
    if (conn === undefined) return
    // A replayed early chunk was counted by the early buffer.
    if (!this._adopting) this._runs.bw.add(conn.c, c.direction === 'tx', c.at, c.data.byteLength)
    if (conn.skip.size > 0 && conn.skip.has(halfOf(c.streamId, c.direction))) {
      this._skipEarly(conn, c.control, c.data.byteLength)
      return
    }
    // The probe may attach a dispatcher.
    if (c.control) this._probeSetup(conn, c)
    const d = conn.dispatcher
    if (d !== null) {
      d.onStreamData(c)
      return
    }
    // The draft has not been identified. Buffer raw, bounded — an unbounded
    // buffer behind a draft that never resolves is a page-killing leak.
    this._bufferPending(conn, c)
  }

  onStreamClose(sessionId: string, streamId: number, at: Mono): void {
    const conn = this._connections.get(sessionId)
    if (conn === undefined) return
    // Resolve the track *before* the dispatcher drops the decoder that knows
    // it. The closing `getStats()` probe fires right after this returns and
    // lands a microtask later, by which point nothing else can answer.
    //
    // The entry is *created* here when there is none, not merely updated. A
    // stream carrying a single subgroup — the ordinary shape — is probed once,
    // at close, so its first reading is also its last and it would otherwise
    // find no entry, resolve no track, and report nothing.
    const existing = conn.ackedByStream.get(streamId)
    if (existing !== undefined) {
      existing.closed = true
      existing.key ??= conn.dispatcher?.trackForStream(streamId, 'tx') ?? null
    } else {
      const key = conn.dispatcher?.trackForStream(streamId, 'tx') ?? null
      // Only for a stream that carried a track. A control stream has no
      // send-side metric to attribute and would just occupy a slot.
      if (key !== null) {
        if (conn.ackedByStream.size >= MAX_ACK_STREAMS) sweepAcks(conn)
        conn.ackedByStream.set(streamId, { last: 0, key, closed: true })
      }
    }
    conn.skip.delete(halfOf(streamId, 'rx'))
    conn.skip.delete(halfOf(streamId, 'tx'))
    conn.dispatcher?.onStreamClose(streamId)
    const code = conn.resets.get(streamId)
    const end = code !== undefined ? 'reset' : conn.errored.has(streamId) ? 'gone' : 'fin'
    const ended = this._runs.onStreamEnd(conn.c, streamId, end, code, at)
    if (ended !== undefined) conn.rollup.onGroupEnd(ended.key, ended.g)
    conn.resets.delete(streamId)
    conn.errored.delete(streamId)
    this._host.onStreamEnd?.(end)
  }

  onStreamError(sessionId: string, streamId: number, error: unknown): void {
    this._connections.get(sessionId)?.errored.add(streamId)
    this._host.onError(error)
  }

  /**
   * Counted against the track the stream carried, which the dispatcher still
   * knows: the hook reports the reset before the stream's close. A stream reset
   * before its header named a track is counted on the connection.
   */
  onStreamReset(sessionId: string, streamId: number, d: Direction, code: number, at: Mono): void {
    if (this._halted) return
    const conn = this._connections.get(sessionId)
    if (conn === undefined) return
    if (d === 'rx') conn.resets.set(streamId, code)
    const key = conn.dispatcher?.trackForStream(streamId, d) ?? null
    if (key !== null) conn.rollup.observeReset(key, code, at)
    else if (conn.dispatcher !== null) conn.rollup.count('resets.untracked', 1)
    this._host.onStreamEnd?.('reset')
  }

  onDatagram(c: DatagramChunk): void {
    if (this._halted) return
    this._host.clockCheck?.(c.at)
    if (this._armed()) {
      this._recorder?.ring.push({
        sessionId: c.sessionId,
        streamId: DORMANT_DATAGRAM_STREAM_ID,
        dir: c.direction,
        control: false,
        atMono: c.at,
        data: c.data,
      })
    }
    const conn = this._connections.get(c.sessionId)
    if (conn === undefined) return
    this._runs.bw.add(conn.c, c.direction === 'tx', c.at, c.data.byteLength)
    if (conn.dispatcher !== null) conn.dispatcher.onDatagram(c)
    else if (conn.pendingDatagrams.length < 512) {
      conn.pendingDatagrams.push({ ...c, data: c.data.slice() })
    }
  }

  onWriterPressure(p: WriterPressure): void {
    if (this._halted) return
    const conn = this._connections.get(p.sessionId)
    if (conn === undefined) return
    conn.rollup.observeWriterReady(p.readyLatencyMs)
    // And again against the track, when the stream has one. `writer.ready` can
    // resolve before the page has written the subgroup header that names the
    // alias, so an unattributed episode is ordinary rather than a fault: it is
    // in the connection histogram above either way, which is what keeps that
    // number a true total.
    const key = conn.dispatcher?.trackForStream(p.streamId, 'tx')
    if (key != null) conn.rollup.observeWriterBlocked(key, p.readyLatencyMs, p.at)
    // Object arrival rate is the pacer's pressure signal; a publish-only
    // session has no arriving objects, so `writer.ready` latency is this
    // package's fallback for it — a choice the spec does not make and nothing
    // has validated.
    this._host.onPressure({
      objectsPerSec: this._objectRate,
      writerReadyMs: p.readyLatencyMs,
      at: p.at,
    })
  }

  /**
   * `WebTransportSendStream.getStats().bytesAcknowledged`, cumulative per
   * stream, differenced here and attributed to the track the stream carries.
   *
   * Chromium-only and feature-detected at the seam, so on every other engine
   * this is simply never called and `ackedBytes` never appears on a row. That
   * is the intended behaviour, not a degraded one — the field's absence is not
   * distinguishable from "nothing was acknowledged" and must not be alerted on.
   */
  onSendStats(sessionId: string, streamId: number, bytesAcknowledged: number, at: Mono): void {
    if (this._halted) return
    if (!Number.isFinite(bytesAcknowledged) || bytesAcknowledged < 0) return
    const conn = this._connections.get(sessionId)
    if (conn === undefined) return

    let acks = conn.ackedByStream.get(streamId)
    if (acks === undefined) {
      if (conn.ackedByStream.size >= MAX_ACK_STREAMS) sweepAcks(conn)
      acks = { last: 0, key: null, closed: false }
      conn.ackedByStream.set(streamId, acks)
    }

    const delta = bytesAcknowledged - acks.last
    if (delta > 0) {
      // Late resolution, for a stream first probed before its subgroup header
      // had been written. `onStreamClose` is the other half of this.
      acks.key ??= conn.dispatcher?.trackForStream(streamId, 'tx') ?? null
      if (acks.key !== null) {
        // Advanced only when the bytes are actually credited. Advancing it on
        // an unattributable reading would silently discard everything
        // acknowledged before the track became known — and those bytes belong
        // to the track as much as the later ones do. Held back, the first
        // reading that can be attributed carries the whole cumulative total,
        // which is what the stat means.
        acks.last = bytesAcknowledged
        conn.rollup.observeAckedBytes(acks.key, delta, at)
      }
    }
    // A closed stream's reading is its last, so the entry has done its job.
    if (acks.closed) conn.ackedByStream.delete(streamId)
  }

  /* ── the sinks ────────────────────────────────────────────────────────── */

  /**
   * The gate, and the only path from a record to the host.
   *
   * A `raw` frame is unreadable without the JSON record that names it and the
   * two must never straddle a body, so `raw` follows the fate of the record
   * before it: `_skipRaw` is set when a JSON record is dropped and the next
   * `raw` is dropped with it.
   */
  private readonly _sink: RecordSink = {
    json: (r: EnvelopeRecord): void => this._writeRecord(r),
    raw: (b: Uint8Array): void => {
      if (this._halted || this._skipRaw) {
        this._skipRaw = false
        return
      }
      try {
        this._host.sink.raw(b)
        this._host.onBytes(b.byteLength)
      } catch (err) {
        this._host.onError(err)
      }
    },
  }

  private _connectionSink(conn: () => Connection, rollup: RollupEngine): ConnectionSink {
    return {
      json: this._sink.json,
      raw: this._sink.raw,
      onObject: (s: ObjectSample): void => {
        if (s.at - this._objWindowStart >= 1000) {
          this._objectRate = this._objectsInWindow
          this._objWindowStart = s.at
          this._objectsInWindow = 0
        }
        this._objectsInWindow += 1
        const c = conn()
        const role: Role = s.key.dir === 'tx' ? 'publisher' : 'subscriber'
        if (!c.roles.has(role)) {
          c.roles.add(role)
          this._writeConnOpen(c)
        }
        rollup.onObject(s)
        if (s.status !== undefined) {
          if (c.draft !== null) this._runs.onMark(c.c, c.draft, s)
        } else this._runs.onObject(c.c, s)
        this._recorder?.onObject(s)
        const lvl = this._host.level()
        if (lvl !== 'baseline') this._writeHdr(c, s, lvl)
      },
      onMark: (m: MarkSample): void => {
        const c = conn()
        if (c.draft !== null) this._runs.onMark(c.c, c.draft, m)
        if ('end' in m.what) rollup.onGroupEnd(m.key, m.groupId)
      },
      onStreamHeader: (h: StreamHeaderSample): void => {
        this._runs.onStreamHeader(conn().c, h)
      },
      onUngrouped: (): void => {
        this._runs.droppedObjects += 1
      },
      onPayload: (streamId: number, at: Mono): void => {
        this._runs.onPayload(conn().c, streamId, at)
      },
      onControlFrame: (e: ControlFrameEvent): void => {
        this._noteControlFrame(e.at)
        if (this._halted) return
        rollup.onControlFrame(e)
      },
      onParseFailure: (k: BucketKey | null, r: ParseFailureReason): void => {
        rollup.onParseFailure(k, r)
      },
      observeControlLatency: (k: ExchangeKind, ms: number): void => {
        rollup.observeControlLatency(k, ms)
      },
      markShared: (k: BucketKey): void => {
        rollup.markShared(k)
      },
    }
  }

  /** With `text`, `r`'s `JSON.stringify`. */
  private _writeRecord(r: EnvelopeRecord, gated = true, text?: string): void {
    if (this._halted && !this._closing) {
      this._skipRaw = true
      return
    }
    // "Never sample a non-droppable type. Under pressure, sample only
    // the droppable ones, and record exactly which."
    if (gated && DROPPABLE.has(r.t) && this._underPressure()) {
      this._droppedRecords += 1
      this._sampledTypes.add(r.t)
      this._skipRaw = true
      return
    }
    try {
      const before = this._host.sink.pendingBytes
      this._host.sink.json(r, text)
      this._host.onBytes(Math.max(0, this._host.sink.pendingBytes - before))
      this._skipRaw = false
    } catch (err) {
      this._host.onError(err)
      this._skipRaw = true
    }
  }

  /**
   * A flight dump, through the droppable gate once for all its slices: a dump
   * missing a middle slice would read as a stall that never happened. The host
   * sends each slice on before the next is written, so the buffer holds about
   * one at a time.
   *
   * Each slice becomes a body of its own, all at once, so a dump the host has
   * no room for would push out bodies it already holds. The dump gives way
   * instead: its oldest slices go, as its oldest objects do past its byte
   * budget, and the slices that remain say `truncated`. A dump of one slice is
   * one record in the open buffer, no larger than a body's worth, and is
   * written as any other record is.
   */
  private _writeDump(slices: readonly FlightRecord[]): void {
    if (slices.length === 0) return
    if (this._halted && !this._closing) {
      this._skipRaw = true
      return
    }
    const fit = this._underPressure() ? 0 : slices.length === 1 ? 1 : this._dumpFit(slices.length)
    if (fit === 0) {
      this._droppedRecords += slices.length
      this._sampledTypes.add('flight')
      this._skipRaw = true
      return
    }
    const kept =
      fit < slices.length
        ? slices.slice(slices.length - fit).map((s) => ({ ...s, truncated: true }))
        : slices
    for (let i = 0; i < kept.length; i++) {
      if (i > 0) {
        try {
          this._host.flush()
        } catch (err) {
          this._host.onError(err)
        }
      }
      this._writeRecord(kept[i] as FlightRecord, false)
    }
  }

  /**
   * How many of a dump's `n` slices the host has room for. A slice encodes to
   * at most a body's worth, never under 1 KB, and its body adds a batch
   * header around it.
   */
  private _dumpFit(n: number): number {
    let room: number
    try {
      room = this._host.dumpRoom()
    } catch (err) {
      this._host.onError(err)
      return 0
    }
    const perBody = Math.max(1024, this._o.config.upload.byteThreshold) + BODY_OVERHEAD_BYTES
    return Math.max(0, Math.min(n, Math.floor(room / perBody)))
  }

  /**
   * One object's header, while detail is raised. Through the droppable gate,
   * so a buffer near its cap sheds these before anything that explains them.
   *
   * Priority and subgroup are read off the counter that reported `s`, here and
   * not on the sample, so a baseline object never carries them.
   */
  private _writeHdr(c: Connection, s: ObjectSample, lvl: DetailLevel): void {
    this._writeRecord(
      HDR,
      true,
      hdrJson(this._origin, c.idJson, s, lvl, c.dispatcher?.fieldsOf(s) ?? null),
    )
  }

  /** A non-droppable record, written past the halt gate. */
  private _writeCritical(r: EnvelopeRecord): void {
    try {
      this._host.sink.json(r)
    } catch (err) {
      this._host.onError(err)
    }
  }

  /** The buffer, as its host weighs it, is close to its cap. Droppable types give way. */
  private _underPressure(): boolean {
    return this._host.sink.pendingBytes > 6 * this._o.config.upload.byteThreshold
  }

  /* ── connection records ───────────────────────────────────────────────── */

  /** A mono time as device µs on the runs' clock. */
  private _us(at: Mono): number {
    return Math.floor((at - (this._o.monoBase ?? 0)) * 1000)
  }

  /**
   * Everything known about `c` so far. Sent again whenever that grows,
   * with the same construction time.
   */
  private _writeConnOpen(c: Connection): void {
    const record: ConnOpenRecord = {
      t: 'conn-open',
      v: 2,
      c: c.c,
      conn: c.id,
      at_us: c.openUs,
      realm: this._o.realm,
      ...(c.readyTs !== undefined ? { ready_us: this._us(c.readyTs + this._origin) } : {}),
      ...(c.draft !== null ? { draft: c.draft } : {}),
      ...(c.protocol !== null ? { protocol: c.protocol } : {}),
      ...(c.offered !== undefined ? { offered: c.offered } : {}),
      ...(c.options !== undefined ? { options: c.options } : {}),
      ...(c.roles.size > 0 ? { roles: [...c.roles] } : {}),
      ...(c.contentId !== '' ? { content: c.contentId } : {}),
      ...(c.degraded !== undefined ? { degraded: c.degraded } : {}),
    }
    this._writeCritical(record)
  }

  /**
   * `c` ended, or (`info` null) recording stops while its transport stays
   * open: then no close is written, since its end is not known.
   */
  private _close(
    c: Connection,
    at: Mono,
    info: SessionCloseInfo | { cause: ConnCloseCause } | null,
  ): void {
    if (c.closed) return
    c.closed = true
    c.awaitingSetup = false
    // The open interval goes out first, so the close is the connection's last
    // word. Past the halt gate, as the close itself is: the session's end
    // detaches the realm before it closes what is still open, and the interval
    // holds everything since the last tick.
    this._closing = true
    try {
      c.rollup.tick(at)
    } catch (err) {
      this._host.onError(err)
    } finally {
      this._closing = false
    }
    if (info !== null) {
      const detail = info as SessionCloseInfo
      const record: ConnCloseRecord = {
        t: 'conn-close',
        v: 2,
        c: c.c,
        conn: c.id,
        at_us: this._us(at),
        cause: info.cause,
        ...(detail.by !== undefined ? { by: detail.by } : {}),
        ...(detail.code !== undefined ? { code: detail.code } : {}),
        ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
        counters: {
          parseFailures: c.rollup.parseFailures,
          bucketsRefused: c.rollup.bucketsRefused,
        },
      }
      this._writeCritical(record)
    }
    this._runs.onConnClose(c.c)
    this._host.onConnGone?.(c.c)
    this._o.ordinalDone?.(c.id)
    this._closedParseFailures += c.rollup.parseFailures
    this._closedBucketsRefused += c.rollup.bucketsRefused
    this._connections.delete(c.id)
    this._closed.push(
      info === null ? this._stateOf(c) : { ...this._stateOf(c), closeCause: info.cause },
    )
    // Bounded: a page that reconnects all day keeps the newest closed ones.
    if (this._closed.length > 64) this._closed.shift()
  }

  private _stateOf(c: Connection): ConnectionState {
    return {
      id: c.id,
      c: c.c,
      realm: this._o.realm,
      origin: c.origin,
      draft: c.draft,
      ...(c.contentId !== '' ? { contentId: c.contentId } : {}),
      state: c.closed
        ? 'closed'
        : c.dispatcher !== null || c.degraded !== undefined
          ? 'open'
          : 'connecting',
    }
  }

  /* ── overrun ──────────────────────────────────────────────────────────── */

  /**
   * Control-plane rate, in a one-second window.
   *
   * "If even the non-droppable types cannot be kept up with — a fuzzing
   * peer, a relay flapping thousands of streams — **stop collecting rather than
   * degrade.**" Control frames are the non-droppable type with an unbounded
   * arrival rate, so they are the signal.
   */
  private _noteControlFrame(at: Mono): void {
    if (at - this._ctrlWindowStart >= 1000) {
      this._ctrlWindowStart = at
      this._ctrlInWindow = 0
    }
    this._ctrlInWindow += 1
    const limit = this._o.config.limits.controlRatePerSec
    if (this._halted || this._ctrlInWindow <= limit) return
    this._overrunAt = at
    this._overrunSignal = `control-plane rate exceeded ${limit}/s`
    this.detach()
    this._host.onOverrun(at, this._overrunSignal)
  }

  /* ── draft loading ────────────────────────────────────────────────────── */

  /**
   * Read the SETUP frame a pre-15 control stream opens with: the draft, from
   * SERVER_SETUP or from a CLIENT_SETUP offering one version, and the offered
   * drafts from CLIENT_SETUP.
   *
   * Only for `moq-00` sessions, where the ALPN names eight drafts at once. Only
   * the **first** chunk of each control-stream half is read: SETUP is the first
   * message on the stream, so a match anywhere else would be a coincidence and
   * not a handshake.
   */
  private _probeSetup(c: Connection, chunk: StreamChunk): void {
    const offer = !c.offerProbed && chunk.direction === 'tx'
    if (!c.awaitingSetup && !offer) return
    const half = `${chunk.streamId}/${chunk.direction}`
    if (c.probedStreams.has(half)) return
    c.probedStreams.add(half)
    if (offer) c.offerProbed = true
    const f = readSetupFrame(chunk.data)
    if (f === undefined) return
    if (offer && !f.server) c.offered = offeredOf(f.versions, draftNumberOfVersion)
    if (c.awaitingSetup) {
      // SERVER_SETUP's version is the selected one, and so is a CLIENT_SETUP's
      // when it offers exactly one.
      const draft = f.versions.length === 1 ? draftOfVersion(f.versions[0] as bigint) : undefined
      if (draft !== undefined) {
        c.awaitingSetup = false
        this._attachDraft(c, LEGACY_PROTOCOL, draft)
        return
      }
      if (f.server) {
        // The server selected a version this build has no decoder for.
        this._giveUp(c, 'unsupported-protocol')
        return
      }
    }
    if (offer && c.offered !== undefined) this._writeConnOpen(c)
  }

  /**
   * The loud failure. The adapter is withheld entirely — two incompatible
   * varint families disagree on the same bytes and return plausible wrong
   * numbers — so the connection degrades to transport-only metrics and the raw
   * control bytes it already shipped. The pending buffer is released rather
   * than held: nothing will ever parse it.
   */
  private _giveUp(c: Connection, reason: NonNullable<ConnOpenRecord['degraded']>): void {
    c.awaitingSetup = false
    c.degraded = reason
    c.pending = []
    c.pendingBytes = 0
    c.pendingDatagrams = []
    this._writeConnOpen(c)
    this._host.onConnReady()
  }

  private _attachDraft(c: Connection, protocol: string, known?: SupportedDraft): void {
    const result = resolveDraft(this._o.drafts, protocol, known)
    if (c.closed || this._halted) return
    if (!result.ok) {
      this._giveUp(c, degradedReasonOf(result.reason))
      return
    }
    c.adapter = result.adapter
    c.draft = result.draft
    this._host.onConn?.(c.c, result.draft, c.relay)
    c.dispatcher = new StreamDispatcher(result.adapter, c.keys, c.sink, {
      slackBytes: this._o.config.limits.maxHeaderSlackBytes,
      maskAuthParams: this._o.config.privacy.maskAuthParams,
    })
    const pending = c.pending
    const datagrams = c.pendingDatagrams
    c.pending = []
    c.pendingBytes = 0
    c.pendingDatagrams = []
    this._writeConnOpen(c)
    this._host.onConnReady()
    // Replay in arrival order. The chunks were copied on the way in, so nothing
    // here is a view onto a page buffer the player has since rewritten.
    for (const chunk of pending) c.dispatcher.onStreamData(chunk)
    for (const d of datagrams) c.dispatcher.onDatagram(d)
  }

  private _bufferPending(c: Connection, chunk: StreamChunk): void {
    const cap = this._o.config.limits.dormantRingBytes
    if (c.pendingBytes + chunk.data.byteLength > cap) {
      if (c.awaitingSetup) {
        // The pre-draft buffer filled and SETUP never named a version. Waiting
        // longer costs memory for a connection that will not be parsed, so this
        // is where a `moq-00` connection gives up — reported as unsupported,
        // which is what it is: MoQT of some version this build could not
        // identify.
        this._giveUp(c, 'unsupported-protocol')
        return
      }
      // Counted, not silently truncated: a connection that lost its opening
      // seconds says so rather than looking like a short one.
      this._droppedRecords += 1
      this._sampledTypes.add('pre-draft-bytes')
      return
    }
    c.pendingBytes += chunk.data.byteLength
    c.pending.push({ ...chunk, data: chunk.data.slice() })
  }

  /* ── the ring and the triggers ────────────────────────────────────────── */

  /**
   * The ring is filled only while the recorder is armed.
   *
   * Armed is "ring overwriting in memory ... nothing parsed, nothing
   * produced, nothing sent". Disarmed it is not a cheaper ring, it is no ring:
   * a session with no triggers configured — the default, since automated mode
   * ships off — pays neither the memory nor the per-chunk copy, and a build
   * without the recorder has no ring at all.
   */
  private _armed(): boolean {
    return this._recorder !== null && triggersArmed(this._o.config.flightRecorder.triggers)
  }

  private _depthBytes(f: FlightRecorderFeature): number {
    try {
      return f.parseDepth(this._o.config.flightRecorder.depth)
    } catch (err) {
      this._host.onError(err)
      return f.parseDepth('32MB')
    }
  }

  /**
   * Replay the control plane the dormant hook held for each connection the
   * observer was just handed, in arrival order, so every decoder starts at
   * the beginning of its control streams.
   *
   * A connection missing here was refused by the transport cap; its bytes
   * have nowhere to go. The skipped halves are installed after the replay,
   * because a cut control stream's held prefix is itself on one of them.
   */
  private _adoptEarly(early: ReadonlyMap<string, EarlyConnection>): void {
    for (const [id, e] of early) {
      const conn = this._connections.get(id)
      if (conn === undefined) continue
      this._adopting = true
      try {
        for (const chunk of e.control) {
          try {
            this.onStreamData(chunk)
          } catch (err) {
            this._host.onError(err)
          }
        }
      } finally {
        this._adopting = false
      }
      this._adoptEarlyBw(conn.c, e)
      for (const half of e.skip) conn.skip.add(half)
      if (e.dropped > 0) {
        this._droppedRecords += e.dropped
        this._sampledTypes.add(EARLY_CONTROL)
      }
      this._countEarlyData(conn, e.dataChunks, e.dataBytes)
    }
  }

  /**
   * The early buffer's seconds, on this realm's timeline only when it is the
   * page's: a worker's early seconds cannot be placed on the page's, so they
   * count as bytes no second places.
   */
  private _adoptEarlyBw(c: number, e: EarlyConnection): void {
    const bw = this._runs.bw
    const exact = (this._o.monoBase ?? 0) === 0
    for (const [sent, secs, pre] of [
      [false, e.bw.rx, e.bw.preRx],
      [true, e.bw.tx, e.bw.preTx],
    ] as const) {
      for (const [i, n] of secs) {
        if (exact) bw.addSecond(c, sent, i, n)
        else bw.addPre(c, sent, n)
      }
      bw.addPre(c, sent, pre)
    }
  }

  /** A chunk on a half that began before this realm attached. */
  private _skipEarly(conn: Connection, control: boolean, bytes: number): void {
    if (control) {
      this._droppedRecords += 1
      this._sampledTypes.add(EARLY_CONTROL)
      return
    }
    this._countEarlyData(conn, 1, bytes)
  }

  /** Object data this realm saw but could not decode, on the connection's rollup. */
  private _countEarlyData(conn: Connection, chunks: number, bytes: number): void {
    if (chunks === 0) return
    conn.rollup.count('early.dataChunks', chunks)
    conn.rollup.count('early.dataBytes', bytes)
  }

  private _adoptDormantRing(entries: readonly RingEntry[]): void {
    const ring = this._recorder?.ring
    if (ring === undefined) return
    for (const e of entries) {
      ring.push({
        sessionId: e.sessionId,
        streamId: e.streamId,
        dir: e.dir,
        control: e.control,
        atMono: e.atMono,
        data: e.data,
      })
    }
  }

  private _onTriggerFired(e: TriggerEvent): void {
    if (this._halted) return
    // Order is load-bearing: the trigger opens a billable capture window
    // and "the pre-trigger dump is that window's first record". Raise first so
    // the dump is stamped at the window's level, then fire.
    this._host.onTrigger(e)
    if (e.kind !== 'player') {
      this._recorder?.fire(e)
      return
    }
    for (const c of this._dumpable()) this._recorder?.fire({ ...e, conn: c.id })
  }

  /** The connection a dump re-parses: the one it names, or the one its track belongs to. */
  private _dumped(e: TriggerEvent): Connection | undefined {
    return e.conn !== undefined ? this._connections.get(e.conn) : this._connectionFor(e.key)
  }

  /** The open connections a `player` dump covers: those with a draft to re-parse them with. */
  private _dumpable(): Connection[] {
    const out: Connection[] = []
    for (const c of this._connections.values())
      if (!c.closed && c.adapter !== undefined) out.push(c)
    return out
  }

  /** The connection whose decoder minted `k`; the newest one with a draft when there is no key. */
  private _connectionFor(k: BucketKey | undefined): Connection | undefined {
    let fallback: Connection | undefined
    for (const c of this._connections.values()) {
      if (k !== undefined && c.rollup.owns(k)) return c
      if (c.adapter !== undefined) fallback = c
    }
    return fallback
  }

  /** Whether `k` is an open subscription or fetch on a connection this realm still has open. */
  private _trackLiveness(k: BucketKey): TrackLiveness {
    const c = this._owner(k)
    return c === undefined || c.closed ? 'ended' : c.keys.liveness(k)
  }

  /** The open connection whose decoder minted `k`, with no fallback. */
  private _owner(k: BucketKey): Connection | undefined {
    for (const c of this._connections.values()) if (c.rollup.owns(k)) return c
    return undefined
  }

  private _rollupOwning(k: BucketKey): RollupEngine | undefined {
    return this._owner(k)?.rollup
  }

  /**
   * Every observer method, wrapped.
   *
   * `types.ts`: "Every method must also be total: a throw here lands in the
   * page's own stack." The hook wraps calls too and routes failures to
   * `onInternalError`, so this is the second of two locks on the same door — and
   * the cheap one, since it costs a closure per install rather than anything per
   * chunk.
   */
  private _guarded(): TransportObserver {
    const wrap = <A extends unknown[]>(f: (...a: A) => void) => {
      return (...a: A): void => {
        try {
          f.apply(this, a)
        } catch (err) {
          this._host.onError(err)
        }
      }
    }
    return {
      onSessionOpen: wrap(this.onSessionOpen),
      onSessionProtocol: wrap(this.onSessionProtocol),
      onSessionClose: wrap(this.onSessionClose),
      onStreamData: wrap(this.onStreamData),
      onStreamClose: wrap(this.onStreamClose),
      onStreamError: wrap(this.onStreamError),
      onStreamReset: wrap(this.onStreamReset),
      onDatagram: wrap(this.onDatagram),
      onWriterPressure: wrap(this.onWriterPressure),
      onSendStats: wrap(this.onSendStats),
    }
  }
}

/** Drop closed entries, oldest first; if none are closed, drop the oldest. */
function sweepAcks(conn: Connection): void {
  for (const [id, a] of conn.ackedByStream) {
    if (a.closed) conn.ackedByStream.delete(id)
  }
  if (conn.ackedByStream.size < MAX_ACK_STREAMS) return
  const oldest = conn.ackedByStream.keys().next()
  if (!oldest.done) conn.ackedByStream.delete(oldest.value)
}
