/**
 * A closed deflate stream made open, so more can follow it in the same gzip
 * member: its final block marked not final, and an empty stored block put
 * after it, which ends the data on a byte boundary.
 *
 * Where the final block starts and where it ends are found by walking the
 * stream's blocks: every Huffman code is decoded, nothing is written out.
 * The walk also checks the stream is whole, so a segment that would make a
 * body ingest cannot read is refused here, before it is sealed.
 */

import type { DeflateSegment } from './segment.js'

/**
 * A canonical Huffman code: codes of each length, the symbols in code order,
 * and a table of `(symbol << 4) | length` by the next {@link FAST} bits, for
 * every code that short; 0 where a code is longer or there is none.
 */
interface Code {
  readonly count: Uint16Array
  readonly symbol: Uint16Array
  readonly fast: Int32Array
}

/** Bits a code is looked up by at once. Longer codes are walked bit by bit. */
const FAST = 9

const bad = (what: string): never => {
  throw new RangeError(`deflate: ${what}`)
}

function code(lengths: ArrayLike<number>, from: number, n: number): Code {
  const count = new Uint16Array(16)
  const symbol = new Uint16Array(n)
  for (let i = 0; i < n; i += 1) {
    const len = lengths[from + i] as number
    count[len] = (count[len] as number) + 1
  }
  const offs = new Uint16Array(16)
  let left = 1
  for (let len = 1; len < 16; len += 1) {
    left = (left << 1) - (count[len] as number)
    if (left < 0) bad('code')
    if (len < 15) offs[len + 1] = (offs[len] as number) + (count[len] as number)
  }
  for (let i = 0; i < n; i += 1) {
    const len = lengths[from + i] as number
    if (len === 0) continue
    const at = offs[len] as number
    symbol[at] = i
    offs[len] = at + 1
  }
  // Deflate sends a code's bits first bit first, so the table is indexed by
  // each code reversed, and by every value of the bits after it.
  const fast = new Int32Array(1 << FAST)
  let c = 0
  let index = 0
  for (let len = 1; len <= FAST; len += 1) {
    c <<= 1
    const k = count[len] as number
    for (let j = 0; j < k; j += 1, c += 1) {
      let r = 0
      for (let b = 0; b < len; b += 1) r |= ((c >> b) & 1) << (len - 1 - b)
      const entry = ((symbol[index + j] as number) << 4) | len
      for (let i = r; i < 1 << FAST; i += 1 << len) fast[i] = entry
    }
    index += k
  }
  return { count, symbol, fast }
}
/** Order the code length code's lengths come in. */
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

/** Extra bits of a length symbol (minus 257) and of a distance symbol. */
const lengthExtra = (s: number): number => (s < 8 || s === 28 ? 0 : (s >> 2) - 1)
const distanceExtra = (s: number): number => (s < 2 ? 0 : (s >> 1) - 1)

/** Base values, built from the extra bits: each base follows the previous range. */
const LENGTH_BASE: number[] = []
const DISTANCE_BASE: number[] = []
for (let s = 0, b = 3; s < 29; s += 1) {
  LENGTH_BASE.push(s === 28 ? 258 : b)
  b += 1 << lengthExtra(s)
}
for (let s = 0, b = 1; s < 30; s += 1) {
  DISTANCE_BASE.push(b)
  b += 1 << distanceExtra(s)
}

let fixed: [Code, Code] | undefined

/**
 * `segment`, opened. Throws `RangeError` when its data is not one whole
 * deflate stream of `segment.size` bytes ending exactly where the data does.
 */
export function openSegment(segment: DeflateSegment): DeflateSegment {
  const data = segment.deflate
  const size = data.byteLength
  /** The next byte to load, and the bits loaded and not yet read, first bit lowest. */
  let next = 0
  let buf = 0
  let have = 0
  let out = 0

  /** Bits read so far. */
  const pos = (): number => next * 8 - have
  const load = (n: number): void => {
    while (have < n) {
      if (next >= size) bad('short')
      buf |= (data[next] as number) << have
      next += 1
      have += 8
    }
  }
  const bits = (n: number): number => {
    if (n === 0) return 0
    load(n)
    const v = buf & ((1 << n) - 1)
    buf >>>= n
    have -= n
    return v
  }
  const decode = (h: Code): number => {
    // As many bits as there are, up to a table index: the end of the data
    // may be nearer than that, and a short code there is still whole.
    while (have < FAST && next < size) {
      buf |= (data[next] as number) << have
      next += 1
      have += 8
    }
    const e = h.fast[buf & ((1 << FAST) - 1)] as number
    const len = e & 15
    if (len !== 0 && len <= have) {
      buf >>>= len
      have -= len
      return e >> 4
    }
    let c = 0
    let first = 0
    let index = 0
    for (let n = 1; n < 16; n += 1) {
      c |= bits(1)
      const count = h.count[n] as number
      if (c - count < first) return h.symbol[index + c - first] as number
      index += count
      first = (first + count) << 1
      c <<= 1
    }
    return bad('symbol')
  }
  const codes = (lit: Code, dist: Code): void => {
    for (;;) {
      let s = decode(lit)
      if (s < 256) out += 1
      else if (s === 256) return
      else {
        s -= 257
        if (s >= 29) bad('length')
        const len = (LENGTH_BASE[s] as number) + bits(lengthExtra(s))
        const d = decode(dist)
        if (d >= 30) bad('distance')
        if ((DISTANCE_BASE[d] as number) + bits(distanceExtra(d)) > out) bad('distance')
        out += len
      }
    }
  }

  let head: number
  for (;;) {
    head = pos()
    const last = bits(1)
    const type = bits(2)
    if (type === 0) {
      // To the byte boundary: the bits loaded past it are whole bytes.
      bits(have & 7)
      const len = bits(16)
      if (bits(16) !== (len ^ 0xffff)) bad('stored')
      // Skip the stored bytes, the loaded ones first.
      const at = pos()
      if (at + len * 8 > size * 8) bad('short')
      next = (at >> 3) + len
      buf = 0
      have = 0
      out += len
    } else if (type === 1) {
      if (fixed === undefined) {
        const l = new Uint8Array(318)
        l.fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288).fill(5, 288)
        fixed = [code(l, 0, 288), code(l, 288, 30)]
      }
      codes(fixed[0], fixed[1])
    } else if (type === 2) {
      const nlen = bits(5) + 257
      const ndist = bits(5) + 1
      const ncode = bits(4) + 4
      if (nlen > 286 || ndist > 30) bad('counts')
      const l = new Uint8Array(nlen + ndist)
      const cl = new Uint8Array(19)
      for (let i = 0; i < ncode; i += 1) cl[ORDER[i] as number] = bits(3)
      const lc = code(cl, 0, 19)
      for (let i = 0; i < l.length; ) {
        const s = decode(lc)
        if (s < 16) {
          l[i++] = s
          continue
        }
        let v = 0
        let rep: number
        if (s === 16) {
          if (i === 0) bad('repeat')
          v = l[i - 1] as number
          rep = 3 + bits(2)
        } else rep = s === 17 ? 3 + bits(3) : 11 + bits(7)
        if (i + rep > l.length) bad('repeat')
        l.fill(v, i, i + rep)
        i += rep
      }
      if (l[256] === 0) bad('end code')
      codes(code(l, 0, nlen), code(l, nlen, ndist))
    } else bad('block type')
    if (last === 1) break
  }
  const end = pos()
  if ((end + 7) >> 3 !== size) bad('trailing data')
  if (out !== segment.size) bad('size')

  // The final bit cleared, the padding after the last block zeroed, then an
  // empty stored block: three zero bits, the padding, LEN 0 and NLEN 0xffff.
  const at = (end + 3 + 7) >> 3
  const deflate = new Uint8Array(at + 4)
  deflate.set(data)
  deflate[head >> 3] = (deflate[head >> 3] as number) & ~(1 << (head & 7))
  deflate[end >> 3] = (deflate[end >> 3] as number) & ((1 << (end & 7)) - 1)
  deflate.set([0, 0, 0xff, 0xff], at)
  return { deflate, crc: segment.crc, size: segment.size, open: true }
}
