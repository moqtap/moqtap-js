/**
 * The frame stream, and the type tag the envelope format forgot.
 *
 * The spec interleaves JSON records and raw byte records, each framed as
 * `[u32 len][payload]`, with **no way for a reader to tell which is which**. The
 * `n` field on the JSON record is never defined and its uses in the sketch are
 * not consistent with any single reading, so it cannot be the discriminator.
 *
 * **Resolved: bit 31 of the length prefix. Set = raw bytes, clear = JSON.** The
 * flag lives in `types.ts` as {@link FRAME_RAW_FLAG} so the writer here and every
 * reader elsewhere cannot drift. Frame lengths are `< 2^31` by construction — a
 * body holds at most 64 × `upload.byteThreshold` uncompressed (2 MB at the
 * default) and a beacon caps near 64 KB — so bit 31 was free. A length-of-zero sentinel would not have worked: an empty raw
 * frame is legal and must stay distinguishable from an empty JSON one.
 *
 * The prefix is **big-endian**, matching MoQT's own control framing (`varint
 * type` + `uint16 BE length`) so nothing in this codebase has to remember which
 * of two endiannesses applies where.
 *
 * Two properties the rest of the package leans on, both tested:
 *
 *  - **Frame streams concatenate.** `take() ++ take()` parses as one stream,
 *    which is what lets the flush module prepend the mandatory first
 *    `BatchRecord` frame at seal time, once the sequence number and key exist,
 *    and lets a page append the frames a worker forwarded, both with a
 *    `Uint8Array.set` instead of a re-encode.
 *  - **Raw frames are copies.** `StreamChunk.data` is a borrowed view onto the
 *    page's own buffer, valid only for the duration of the callback; the page
 *    may write through the same `ArrayBuffer` on its next frame. A retained view
 *    would silently rewrite already-encoded history.
 *
 * Never base64: it inflates 33% before compression and gzip cannot recover it on
 * high-entropy header bytes.
 */

import { MQ2001, MQ2002, MQ2003, MQ2004 } from '../codes.js'
import { type EnvelopeRecord, FRAME_LENGTH_MASK, FRAME_RAW_FLAG } from '../types.js'
import { BODY_MAGIC } from './body.js'

/** Bytes of the big-endian `u32` length-and-flag prefix in front of every frame. */
const PREFIX_BYTES = 4

/**
 * Largest payload one frame can carry, since bit 31 is the type tag. Nothing in
 * this package approaches it: a body holds at most 64 × `upload.byteThreshold`
 * uncompressed (2 MB at the default) and a beacon caps near 64 KB. The guard
 * turns a bug elsewhere into a throw rather than a frame whose length silently
 * reads as `raw`.
 */
const MAX_FRAME_BYTES = FRAME_LENGTH_MASK

const DEFAULT_INITIAL_BYTES = 4096

const ENCODER = new TextEncoder()

/**
 * Accumulates frames into one contiguous buffer.
 *
 * Not a stream: streaming request bodies are refused on every browser, so
 * a body is always built whole and then handed to `encodeBody`. Growth is
 * amortised doubling, which for a 32 KB seal from a 4 KB start is three
 * reallocations per batch.
 */
export class FrameWriter {
  private _buf: Uint8Array
  private _view: DataView
  private _len = 0
  private _frames = 0
  private readonly _initialBytes: number

  constructor(opts?: { initialBytes?: number }) {
    const requested = opts?.initialBytes
    this._initialBytes =
      requested !== undefined && requested > 0 ? Math.ceil(requested) : DEFAULT_INITIAL_BYTES
    this._buf = new Uint8Array(this._initialBytes)
    this._view = new DataView(this._buf.buffer)
  }

  /** Bytes written so far — prefixes included, so it is directly comparable to the 32 KB. */
  get byteLength(): number {
    return this._len
  }

  get frameCount(): number {
    return this._frames
  }

  /**
   * One JSON frame. Length prefix has bit 31 **clear**.
   *
   * Throws — atomically — if the record cannot be stringified. `JSON.stringify`
   * throws on a `bigint`, which is why `RollupTrackWire.key.v` is a decimal
   * string and not a number, and a half-written frame would desynchronise every
   * byte after it. The payload is encoded completely before the buffer is
   * touched, so a throw leaves the writer byte for byte as it was and the caller
   * can carry on with the frames already accumulated.
   */
  json(record: EnvelopeRecord): void {
    this.text(JSON.stringify(record))
  }

  /** One JSON frame from a record's `JSON.stringify`, encoded straight into the buffer. */
  text(json: string): void {
    // At most three bytes per UTF-16 unit.
    this._reserve(PREFIX_BYTES + json.length * 3)
    const n = ENCODER.encodeInto(json, this._buf.subarray(this._len + PREFIX_BYTES)).written
    if (n > MAX_FRAME_BYTES) throw new RangeError(`${MQ2001}: ${n}`)
    this._view.setUint32(this._len, n, false)
    this._len += PREFIX_BYTES + n
    this._frames++
  }

  /**
   * One raw frame. Length prefix has bit 31 **set**. The bytes are copied.
   *
   * Raw and never base64. Must be preceded in the same body by the JSON
   * record that describes it (`ctrl`) — a raw frame alone is unreadable
   * — which is `RecordSink`'s contract, not something this writer can check.
   */
  raw(bytes: Uint8Array): void {
    this._frame(bytes, true)
  }

  /**
   * Frames another writer already encoded, appended verbatim.
   *
   * `frames` must be whole frames — the output of {@link take} — and `count`
   * how many there are. A worker's records reach the page this way, so the
   * page copies bytes and never parses or re-encodes them.
   */
  append(frames: Uint8Array, count: number): void {
    this._reserve(frames.byteLength)
    this._buf.set(frames, this._len)
    this._len += frames.byteLength
    this._frames += count
  }

  /**
   * Hand back the buffer behind an earlier {@link take} once nothing reads it,
   * to write into from now on when it is the larger. A probe forwarding
   * hundreds of kilobytes four times a second otherwise leaves as much
   * garbage, and a worker carrying that much unreleased `ArrayBuffer` memory
   * slows down at everything it allocates.
   */
  recycle(taken: Uint8Array): void {
    const buf = new Uint8Array(
      taken.buffer,
      taken.byteOffset,
      taken.buffer.byteLength - taken.byteOffset,
    )
    if (buf.byteLength <= this._buf.byteLength || buf.byteLength < this._len) return
    buf.set(this._buf.subarray(0, this._len))
    this._buf = buf
    this._view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  /** The frames so far, as a view the next write may overwrite. Nothing is reset. */
  peek(): Uint8Array {
    return this._buf.subarray(0, this._len)
  }

  /**
   * Remove the first `count` frames, `bytes` long, and keep the rest. The
   * caller has already copied them: the bytes after them move into their place.
   */
  drop(bytes: number, count: number): void {
    if (!(bytes >= 0 && bytes <= this._len && count >= 0 && count <= this._frames)) {
      throw new RangeError('drop')
    }
    this._buf.copyWithin(0, bytes, this._len)
    this._len -= bytes
    this._frames -= count
  }

  /**
   * The frames, with no preamble, and reset.
   *
   * The returned view owns its buffer outright: the writer allocates a fresh
   * one, so later frames cannot rewrite bytes a caller is still holding — or
   * still compressing, since `encodeBody` reads asynchronously.
   *
   * It is a view, not a trimmed copy, so the buffer behind it may be up to twice
   * as long as the frames. Deliberate: what gets persisted and uploaded is
   * `encodeBody`'s output, allocated at exactly the body's size, so nothing pays
   * for the slack in IndexedDB or on the wire.
   */
  take(): Uint8Array {
    const out = this._buf.subarray(0, this._len)
    this._buf = new Uint8Array(this._initialBytes)
    this._view = new DataView(this._buf.buffer)
    this._len = 0
    this._frames = 0
    return out
  }

  private _frame(payload: Uint8Array, raw: boolean): void {
    if (payload.length > MAX_FRAME_BYTES) {
      throw new RangeError(`${MQ2001}: ${payload.length}`)
    }
    this._reserve(PREFIX_BYTES + payload.length)
    // `>>> 0` because JavaScript's bitwise operators coerce to int32: with bit 31
    // set, `payload.length | FRAME_RAW_FLAG` is negative and `setUint32` would be
    // handed a negative number. It writes the same four bytes only by accident,
    // and every reader has to do the same to get the length back out.
    const prefix = raw ? (payload.length | FRAME_RAW_FLAG) >>> 0 : payload.length
    this._view.setUint32(this._len, prefix, false)
    this._buf.set(payload, this._len + PREFIX_BYTES)
    this._len += PREFIX_BYTES + payload.length
    this._frames++
  }

  private _reserve(n: number): void {
    const need = this._len + n
    if (need <= this._buf.length) return
    let cap = this._buf.length || DEFAULT_INITIAL_BYTES
    while (cap < need) cap *= 2
    const next = new Uint8Array(cap)
    next.set(this._buf.subarray(0, this._len))
    this._buf = next
    this._view = new DataView(next.buffer)
  }
}

/**
 * Walk a frame stream.
 *
 * `body` is the **decompressed frames**, with no preamble — what
 * `FrameWriter.take()` produced, or what is left of a POST body after
 * `readPreamble` and, if its flag says so, gunzip.
 *
 * `payload` is a **view** into `body`, not a copy: a reader that keeps one past
 * the iteration must copy it. Nothing on the collector's own path reads frames
 * back — this is the reference decoder ingest, the tests and anyone debugging a
 * body share, and it lives beside the writer so the two ends of a format with a
 * one-bit tag cannot drift apart.
 *
 * Throws on a truncated or malformed stream rather than yielding what it has.
 * Each POST is a complete, self-contained frame stream, so a frame never
 * straddles a body and a partial one means the body is damaged: discardable
 * whole, and quietly returning its readable prefix would let damaged data
 * through.
 */
export function* readFrames(body: Uint8Array): Generator<{ raw: boolean; payload: Uint8Array }> {
  if (startsWithBodyMagic(body)) {
    throw new RangeError(MQ2002)
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  let i = 0
  while (i < body.length) {
    if (body.length - i < PREFIX_BYTES) {
      throw new RangeError(`${MQ2003}: ${i} ${body.length - i}`)
    }
    const prefix = view.getUint32(i, false)
    const raw = (prefix & FRAME_RAW_FLAG) !== 0
    const length = (prefix & FRAME_LENGTH_MASK) >>> 0
    i += PREFIX_BYTES
    if (body.length - i < length) {
      throw new RangeError(`${MQ2004}: ${i} ${length} ${body.length - i}`)
    }
    yield { raw, payload: body.subarray(i, i + length) }
    i += length
  }
}

/** Part of a frame stream: whole frames, and how many. */
export interface FrameSpan {
  readonly bytes: Uint8Array
  readonly count: number
}

/**
 * Cut a frame stream of `count` frames into spans of about `target` bytes.
 *
 * Cuts fall only in front of a JSON frame: a raw frame is unreadable without
 * the record before it, so the two never land in different bodies. A span is
 * longer than `target` only by the frames that cannot be parted from its last
 * cut. The spans are views into `frames`. With `most`, no more than that
 * many spans are cut, and the frames after the last of them are left out.
 */
export function splitFrames(
  frames: Uint8Array,
  count: number,
  target: number,
  most = Number.POSITIVE_INFINITY,
): FrameSpan[] {
  if (frames.byteLength <= target) return [{ bytes: frames, count }]
  const view = new DataView(frames.buffer, frames.byteOffset, frames.byteLength)
  const out: FrameSpan[] = []
  let start = 0
  let n = 0
  let i = 0
  while (i + PREFIX_BYTES <= frames.byteLength) {
    const prefix = view.getUint32(i, false)
    if ((prefix & FRAME_RAW_FLAG) === 0 && n > 0 && i - start >= target) {
      out.push({ bytes: frames.subarray(start, i), count: n })
      if (out.length >= most) return out
      start = i
      n = 0
    }
    i += PREFIX_BYTES + ((prefix & FRAME_LENGTH_MASK) >>> 0)
    n += 1
  }
  out.push({ bytes: frames.subarray(start), count: n })
  return out
}

/**
 * The longest front of a frame stream of `count` frames that is at most `max`
 * bytes and ends in front of a JSON frame, as {@link splitFrames} cuts. When
 * the first record and its raw frames are longer than `max` on their own,
 * they are the front.
 */
export function frontWithin(frames: Uint8Array, count: number, max: number): FrameSpan {
  if (frames.byteLength <= max) return { bytes: frames, count }
  const view = new DataView(frames.buffer, frames.byteOffset, frames.byteLength)
  let cut = -1
  let cutCount = 0
  let n = 0
  let i = 0
  while (i + PREFIX_BYTES <= frames.byteLength) {
    const prefix = view.getUint32(i, false)
    if ((prefix & FRAME_RAW_FLAG) === 0 && n > 0) {
      if (i > max) {
        if (cut < 0) {
          cut = i
          cutCount = n
        }
        break
      }
      cut = i
      cutCount = n
    }
    i += PREFIX_BYTES + ((prefix & FRAME_LENGTH_MASK) >>> 0)
    n += 1
  }
  if (cut < 0) return { bytes: frames, count }
  return { bytes: frames.subarray(0, cut), count: cutCount }
}

/**
 * A frame stream can never begin with the body magic: `4d 51 54 43` reads as a
 * JSON frame 1,297,175,619 B long, orders of magnitude past anything this
 * package seals. So the check is unambiguous, and it turns the one mistake a
 * reader of this format will actually make — passing a body with its preamble
 * still on — into a diagnosis.
 */
function startsWithBodyMagic(body: Uint8Array): boolean {
  if (body.length < BODY_MAGIC.length) return false
  for (let i = 0; i < BODY_MAGIC.length; i++) {
    if (body[i] !== BODY_MAGIC[i]) return false
  }
  return true
}
