/**
 * An `hdr` record written as text is the record's `JSON.stringify`, byte for
 * byte, in every shape a sample takes, and frames the same as `json()` does.
 */

import { describe, expect, it } from 'vitest'
import { hdrJson } from '../../api/realm.js'
import { FrameWriter } from '../../envelope/frame-writer.js'
import { FrameBuffer } from '../../flush/frame-buffer.js'
import {
  type BucketKey,
  bucketKeyWire,
  type DetailLevel,
  type HdrRecord,
  type ObjectHeaderFields,
  type ObjectSample,
} from '../../types.js'

/** The `hdr` record as an object: what `hdrJson` must stringify to. */
function hdrRecord(
  origin: number,
  conn: string,
  s: ObjectSample,
  lvl: DetailLevel,
  f: ObjectHeaderFields | null,
): HdrRecord {
  return {
    t: 'hdr',
    ts: s.at - origin,
    lvl,
    conn,
    key: bucketKeyWire(s.key),
    ...(s.streamId !== undefined ? { streamId: s.streamId } : {}),
    group: s.groupId.toString(),
    object: s.objectId.toString(),
    ...(s.status !== undefined ? { status: Number(s.status) } : {}),
    ...(lvl === 'headers+sizes' || lvl === 'headers+data' ? { size: s.payloadBytes } : {}),
    ...(f !== null && f.priority >= 0 ? { priority: f.priority } : {}),
    ...(f !== null && f.subgroupId !== null ? { subgroup: f.subgroupId.toString() } : {}),
  }
}

const KEYS: BucketKey[] = [
  Object.freeze({ dir: 'rx', kind: 'alias', id: 7n, epoch: 0 }),
  Object.freeze({ dir: 'tx', kind: 'fetch', id: 2n ** 62n - 1n, epoch: 3 }),
]

const base: ObjectSample = {
  key: KEYS[0] as BucketKey,
  groupId: 12n,
  objectId: 0n,
  headerBytes: 4,
  payloadBytes: 11_000,
  at: 1234.5678901,
  path: 'sub_stream',
  sub: 0n,
  fo: false,
  foKnown: false,
  eog: false,
}

const samples: ObjectSample[] = [
  base,
  { ...base, streamId: 9 },
  { ...base, streamId: 0, key: KEYS[1] as BucketKey, groupId: 2n ** 62n, objectId: 99n },
  { ...base, streamId: 3, status: 3n, payloadBytes: 0 },
  { ...base, status: 2n ** 63n },
  { ...base, at: 0.1 + 0.2, payloadBytes: 0 },
  { ...base, at: 1e21 },
  { ...base, at: -0 },
  { ...base, at: Number.NaN, streamId: 1 },
  { ...base, path: 'datagram', sub: null },
]

const fields: (ObjectHeaderFields | null)[] = [
  null,
  { priority: 128, subgroupId: 5n },
  { priority: -1, subgroupId: null },
  { priority: 0, subgroupId: 0n },
]

const levels: DetailLevel[] = ['headers', 'headers+sizes', 'headers+data']
const conns = ['wt-0', '7c9e6679-7425-40de-944b-e07fc1f3ae66', 'q"\\é 😀']

describe('hdrJson', () => {
  it('is the record JSON.stringify writes', () => {
    let n = 0
    for (const s of samples)
      for (const f of fields)
        for (const lvl of levels)
          for (const conn of conns)
            for (const origin of [0, 1000.25]) {
              const want = JSON.stringify(hdrRecord(origin, conn, s, lvl, f))
              expect(hdrJson(origin, JSON.stringify(conn), s, lvl, f)).toBe(want)
              n++
            }
    expect(n).toBe(samples.length * fields.length * levels.length * conns.length * 2)
  })

  it('frames as json() frames the record', () => {
    const a = new FrameWriter({ initialBytes: 8 })
    const b = new FrameWriter({ initialBytes: 8 })
    for (const conn of conns) {
      const r = hdrRecord(5, conn, { ...base, streamId: 2 }, 'headers+sizes', null)
      a.json(r)
      b.text(JSON.stringify(r))
    }
    expect(b.frameCount).toBe(a.frameCount)
    expect(b.take()).toEqual(a.take())
  })

  it('numbers as json() numbers, in a buffer that does', () => {
    let a = 0
    let b = 0
    const x = new FrameBuffer({ rseq: () => ++a })
    const y = new FrameBuffer({ rseq: () => ++b })
    for (const conn of conns) {
      const r = hdrRecord(5, conn, base, 'headers', { priority: 1, subgroupId: 0n })
      x.json(r)
      y.json({ t: 'hdr' } as HdrRecord, JSON.stringify(r))
    }
    expect(y.records).toBe(x.records)
    expect(y.peek()).toEqual(x.peek())
  })
})
