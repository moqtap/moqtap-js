import {
  batchJson,
  CONTRACT_BODY_VERSION,
  preambleFrame,
  preambleFrameLength,
  rseqRanges,
} from '../envelope/contract.js'
import {
  BODY_PREAMBLE_BYTES,
  type DeflateSegment,
  FrameWriter,
  frontWithin,
  gzip,
  gzipSupported,
  idempotencyKey,
  joinSegment,
  readPreamble,
  writePreamble,
} from '../envelope/index.js'
import type { Taken } from '../rollup/runs.js'
import {
  type BucketKey,
  bucketKeyString,
  type ClockSource,
  type DetailLevel,
  type SessionIdSource,
  type Timing,
} from '../types.js'
import {
  type Emitter,
  encodeFacts,
  MAX_BODY_CONNS,
  MAX_BODY_TRACKS,
  RECORD_BASE_US,
} from './emitter.js'
import { FrameBuffer, type FrameBufferOptions } from './frame-buffer.js'
import type { Chunk } from './idb.js'

/**
 * The flush buffer and the thing that seals it: records go in as frames, and a
 * **chunk** comes out — one self-contained, keyed v2 body.
 *
 * Sealing is not releasing. This class and `schedule.ts` decide only *when* a
 * chunk is sealed; `pacer.ts` decides how fast sealed chunks leave. If pressure
 * could stretch the sealing interval instead, the "a crash loses at most 60
 * seconds" bound would fail exactly when congestion makes a crash likely.
 *
 * **A seal is synchronous.** It takes the frames, takes the emitter's next
 * body number, derives the key, and returns the chunk, all in one turn. Compression and the IndexedDB copy come after, on
 * the chunk that already exists, so there is no moment at which a number is
 * taken and the body it names exists nowhere.
 *
 * A body is the 8-byte header, the uncompressed preamble `{v: 2, i, em, seal}`,
 * then the batch record and the buffered records, `run` and `mark` among
 * them, gzipped once that pays. The numbers are the emitter's, so a new
 * session continues them.
 */

export interface FlushQueueOptions extends Omit<FrameBufferOptions, 'rseq' | 'onRelease'> {
  readonly sessionId: string
  readonly emitter: Emitter
  /** The page's raw monotonic clock, ms, and wall time. */
  readonly clock?: ClockSource
  /** The level a record was produced at, for the batch record's `lvl`. Default `baseline`. */
  readonly level?: () => DetailLevel
  /** The seal interval in force, ms. */
  readonly sealMs?: () => number
  /**
   * Monotonic ms the next seal is due, read once per body with the body's
   * `through`; undefined when nothing is scheduled, as when the body after it
   * is sealed at once.
   */
  readonly nextSeal?: (throughMs: number) => number | undefined
  /** Records dropped on the device before encoding, cumulative. */
  readonly droppedRecords?: () => number
  /**
   * Seals what is buffered. Called before a record that would take the open
   * body past `MAX_BODY_CONNS` connections, and before a write past the cap.
   */
  readonly full?: () => void
  /** The integrator's offset to UTC as of now, read at each seal. */
  readonly appClock?: () => AppOffset | undefined
  /** The timing records are encoded at, read as each is buffered. */
  readonly timing?: () => Timing
  /** Where the browsing-session id came from, read at each seal. */
  readonly ss?: () => SessionIdSource | undefined
}

/** An offset to UTC, µs: `utc − mono`, its bound, and the mono µs it was read at. */
export interface AppOffset {
  readonly oUs: number
  readonly eUs: number
  readonly atUs: number
}

/** What a seal stamps on the batch frame besides the key. */
export interface SealOptions {
  /** The instance's last body. */
  readonly final?: boolean
  /** With nothing buffered, a body of only the batch record rather than none. */
  readonly idle?: boolean
}

/** The first `count` frames of the open stream, `bytes` long. */
export interface PackedFront {
  readonly bytes: number
  readonly count: number
}

/** The open stream's front, gzipped into `segment`. */
export interface PackedFrames extends PackedFront {
  readonly segment: DeflateSegment
}

const platformClock: ClockSource = {
  now: () => performance.now(),
  wall: () => Date.now(),
}

const ssOf = (ss: SessionIdSource | undefined): { ss?: SessionIdSource } =>
  ss === undefined ? {} : { ss }

/** A body's preamble and its frames before the buffered ones. */
interface Head {
  readonly seq: number
  readonly throughUs: number
  readonly key: string
  readonly preamble: Uint8Array
  readonly frames: Uint8Array
}

export class FlushQueue extends FrameBuffer {
  private readonly _sessionId: string
  private readonly _emitter: Emitter
  private readonly _clock: ClockSource
  private readonly _level: () => DetailLevel
  private readonly _sealMs: () => number
  private readonly _nextSeal: (throughMs: number) => number | undefined
  private readonly _dropped: () => number
  private readonly _appClock: () => AppOffset | undefined
  private readonly _timing: () => Timing
  private readonly _ss: () => SessionIdSource | undefined
  private readonly _full: () => void
  /** The timing of the buffered records: a body holds one. */
  private _bufTiming: Timing = 'object'

  constructor(opts: FlushQueueOptions) {
    super({
      ...opts,
      rseq: () => opts.emitter.takeRseq(),
      onRelease: (r) => opts.emitter.releaseTracks(r.ti),
    })
    this._sessionId = opts.sessionId
    this._emitter = opts.emitter
    this._clock = opts.clock ?? platformClock
    this._level = opts.level ?? (() => 'baseline')
    this._sealMs = opts.sealMs ?? (() => 60_000)
    this._nextSeal = opts.nextSeal ?? (() => undefined)
    this._dropped = opts.droppedRecords ?? (() => this.droppedRecords)
    this._appClock = opts.appClock ?? (() => undefined)
    this._timing = opts.timing ?? (() => 'object')
    this._ss = opts.ss ?? (() => undefined)
    this._full = opts.full ?? (() => {})
  }

  /** The number the next seal will take. Bodies so far are `0 … nextSeq - 1`. */
  get nextSeq(): number {
    return this._emitter.nextSeq
  }

  get instanceId(): string {
    return this._emitter.instanceId
  }

  /**
   * Buffer runs, marks and stream ends as records, numbered now. `full` is
   * called before a record whose tracks or connections the open body could
   * not list on top of its own, to seal what is buffered.
   */
  writeFacts(t: Taken, full: () => void = () => {}): void {
    if (
      t.runs.length === 0 &&
      t.marks.length === 0 &&
      t.ends.length === 0 &&
      (t.bw === undefined || t.bw.length === 0) &&
      (t.runEnds === undefined || t.runEnds.length === 0)
    ) {
      return
    }
    const e = this._emitter
    const timing = this._timing()
    // A body holds records of one timing: what is buffered at another is sealed first.
    if (timing !== this._bufTiming && this.records > 0) full()
    if (this.records === 0) this._bufTiming = timing
    e.noteTotals(t.runs)
    encodeFacts(
      e,
      t,
      (f) => {
        for (const r of f.records) e.retainTracks(r.refs.ti)
        this.facts(f)
      },
      (part, conns) => this._room(part, conns),
      full,
      this._bufTiming,
    )
  }

  /** Whether the open body can list a record naming `part`'s tracks and `conns` too. */
  private _room(part: readonly { readonly key: BucketKey }[], conns: ReadonlySet<number>): boolean {
    if (this.records === 0) return true
    const e = this._emitter
    const objs = new Set<BucketKey>()
    for (const x of part) objs.add(x.key)
    if (e.trackCount + objs.size > MAX_BODY_TRACKS) {
      const fresh = new Set<string>()
      for (const x of part) if (!e.hasTrack(x.key)) fresh.add(bucketKeyString(x.key))
      if (e.trackCount + fresh.size > MAX_BODY_TRACKS) return false
    }
    const named = this.namedConns
    let n = named.size
    for (const c of conns) if (!named.has(c)) n += 1
    return n <= MAX_BODY_CONNS
  }

  protected override beforeConn(c: number): void {
    const named = this.namedConns
    if (named.size >= MAX_BODY_CONNS && !named.has(c)) this._full()
  }

  /**
   * Seal the open frame stream into a keyed chunk, or return `null` when
   * there is nothing to seal and `idle` is not set, in which case no number
   * is taken.
   *
   * The body is uncompressed and complete. It can be uploaded or beaconed as
   * it stands; {@link compress} replaces it with a smaller one when gzip pays.
   */
  seal(o: SealOptions = {}): Chunk | null {
    if (this.frameCount === 0 && o.idle !== true) return null
    // The body is made before anything is taken, so a seal that throws or is
    // cut short leaves its number and frames for the next seal.
    const head = this._head(o, this.records)
    const chunk = this._chunk(head, false, head.frames, this.peek())
    this.takeFrames()
    this._taken(head, this.frameCount === 0)
    return chunk
  }

  /**
   * Seal the open stream's first frames, gzipped into `segment` and described
   * by `front`, into one keyed chunk, already compressed. The frames after
   * them stay open for the next seal, or with `rest` follow them in the body
   * uncompressed, which takes an {@link DeflateSegment.open | open} segment.
   */
  sealSegment(
    segment: DeflateSegment,
    o: SealOptions,
    front: PackedFront,
    rest = false,
    max = Number.POSITIVE_INFINITY,
  ): Chunk | null {
    if (!(front.bytes <= this.pendingBytes && front.count <= this.frameCount)) {
      throw new RangeError('front')
    }
    const head = this._head(o, rest ? this.records : this.recordsIn(front.bytes, front.count))
    const member = joinSegment(
      head.frames,
      segment,
      rest ? this.peek().subarray(front.bytes) : undefined,
    )
    if (BODY_PREAMBLE_BYTES + head.preamble.byteLength + member.byteLength > max) return null
    const chunk = this._chunk(head, true, member)
    if (rest) this.drop(this.pendingBytes, this.frameCount)
    else this.drop(front.bytes, front.count)
    this._taken(head, this.frameCount === 0)
    return chunk
  }

  /**
   * Seal the longest front of the stream whose body is at most `max` bytes
   * uncompressed, cut in front of a JSON frame; the rest stay open.
   * {@link compress} only ever makes a body smaller, so the body sent is no
   * larger. A first record longer than that on its own is sealed alone.
   * `final` applies only to a body that takes every frame. `null` when there
   * is nothing to seal.
   */
  sealWithin(max: number, o: SealOptions = {}): Chunk | null {
    if (this.frameCount === 0) return null
    const frames = this.peek()
    let room = max - BODY_PREAMBLE_BYTES
    for (;;) {
      const span = frontWithin(frames, this.frameCount, room)
      const n = span.bytes.byteLength
      const all = span.count === this.frameCount
      const head = this._head(
        { ...o, final: o.final === true && all },
        this.recordsIn(n, span.count),
      )
      const over = BODY_PREAMBLE_BYTES + head.preamble.byteLength + head.frames.byteLength + n - max
      // The front shrinks by what the preamble and batch record take; a front
      // longer than its room is a first record that cannot be cut.
      if (over > 0 && n <= room) {
        room = n - over
        continue
      }
      const chunk = this._chunk(head, false, head.frames, span.bytes)
      this.drop(n, span.count)
      this._taken(head, this.frameCount === 0)
      return chunk
    }
  }

  /** The frames of `head`'s body are taken: its number and interval are used up. */
  private _taken(head: Head, empty: boolean): void {
    this._emitter.sealed(head.seq, head.throughUs)
    if (empty) this._emitter.sweepClosed()
  }

  /** Number and key a body of the first `records` buffered records, and build its preamble and batch. */
  private _head(o: SealOptions, records: number): Head {
    const e = this._emitter
    const fromUs = e.throughUs
    const throughUs = Math.max(fromUs, Math.floor(this._clock.now() * 1000))
    const refs = this.refsOf(records)
    const seq = e.nextSeq
    const key = idempotencyKey(this._sessionId, e.instanceId, seq)
    const sample = e.clock.latest()
    const app = this._appClock()
    const w = new FrameWriter({ initialBytes: 512 })
    w.json(
      batchJson({
        sessionId: this._sessionId,
        instanceId: e.instanceId,
        seq,
        idempotencyKey: key,
        final: o.final === true,
        lvl: this._level(),
        clk: {
          baseUs: RECORD_BASE_US,
          epoch: e.clock.epoch,
          resUs: e.clock.resUs,
          ...(sample !== undefined ? { sample } : {}),
          ...(app !== undefined ? { app } : {}),
        },
        tail: {
          ...(e.lastRseq !== undefined ? { lastRseq: e.lastRseq } : {}),
          preDrop: { records: this._dropped(), objects: e.droppedObjects },
          conn: e.tailConns(),
        },
        conn: e.bodyConns(refs.c),
        trk: e.bodyTracks(refs.ti),
        timing: this._bufTiming,
        ...ssOf(this._ss()),
      }),
    )
    const preamble = preambleFrame({
      i: e.instanceId,
      em: rseqRanges(this.rseqsOf(records)),
      seal: {
        seq,
        fromUs,
        throughUs,
        ms: this._sealMs(),
        ...(o.final === true ? {} : { nextUs: this._nextUs(throughUs) }),
      },
    })
    return { seq, throughUs, key, preamble, frames: w.take() }
  }

  /** When the body after one sealed through `throughUs` is due, µs. */
  private _nextUs(throughUs: number): number {
    const next = this._nextSeal(throughUs / 1000)
    // Rounded: a seal counted from `throughUs` states it plus the interval exactly.
    return next === undefined ? throughUs : Math.max(throughUs, Math.round(next * 1000))
  }

  private _chunk(head: Head, gzipped: boolean, ...parts: Uint8Array[]): Chunk {
    let length = BODY_PREAMBLE_BYTES + head.preamble.byteLength
    for (const p of parts) length += p.byteLength
    const bytes = new Uint8Array(length)
    bytes.set(writePreamble({ version: CONTRACT_BODY_VERSION, gzipped }), 0)
    let at = BODY_PREAMBLE_BYTES
    bytes.set(head.preamble, at)
    at += head.preamble.byteLength
    for (const p of parts) {
      bytes.set(p, at)
      at += p.byteLength
    }
    return {
      sessionId: this._sessionId,
      instanceId: this._emitter.instanceId,
      seq: head.seq,
      idempotencyKey: head.key,
      createdWallMs: this._clock.wall(),
      bytes,
      level: this._level(),
      attempts: 0,
    }
  }
}

/**
 * Replace a sealed chunk's body with its gzipped form when that is smaller.
 * The preamble stays uncompressed; a body sealed already compressed is left
 * as it is.
 *
 * After the seal, never inside it: `CompressionStream` is asynchronous, and the
 * chunk is already numbered, keyed and in the outbox. Both forms carry the same
 * frames under the same key, so whichever one an upload happens to send, ingest
 * decodes the same body. Never rejects.
 */
export async function compress(chunk: Chunk): Promise<void> {
  const head = readPreamble(chunk.bytes)
  if (head === null || head.gzipped || !gzipSupported()) return
  const pre = preambleFrameLength(chunk.bytes, BODY_PREAMBLE_BYTES)
  if (pre < 0) return
  const at = BODY_PREAMBLE_BYTES + pre
  const frames = chunk.bytes.subarray(at)
  let z: Uint8Array
  try {
    z = await gzip(frames)
  } catch {
    return
  }
  if (z.byteLength >= frames.byteLength) return
  const out = new Uint8Array(at + z.byteLength)
  out.set(chunk.bytes.subarray(0, at), 0)
  out.set(writePreamble({ version: head.version, gzipped: true }), 0)
  out.set(z, at)
  chunk.bytes = out
}
