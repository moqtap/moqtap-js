/**
 * What a worker's probe posts its page over a draft-14 1080p60 session, pinned
 * byte for byte: the frames (`hdr`, `flight`, `ctrl`, `conn-open` and raw
 * control bytes), and the runs, marks, bandwidth and rollups beside them. A
 * change to how the probe computes any of it must leave these digests alone.
 */

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { readFrames } from '../../envelope/index.js'
import { runSession, type SessionOptions } from '../support/worker-session.js'

interface Output {
  readonly records: Record<string, number>
  readonly frames: string
  readonly rest: string
  readonly byType: Record<string, string>
}

const hash = (h: ReturnType<typeof createHash>): string => h.digest('hex').slice(0, 16)

async function output(o: SessionOptions): Promise<Output> {
  const r = await runSession(o)
  expect(r.errors).toEqual([])
  const frames = createHash('sha256')
  const rest = createHash('sha256')
  const types = new Map<string, ReturnType<typeof createHash>>()
  const records: Record<string, number> = {}
  const decoder = new TextDecoder()
  for (const p of r.posts) {
    const parts = (p.parts ?? []) as { frames: ArrayBuffer; byteLength: number }[]
    for (const part of parts) {
      const bytes = new Uint8Array(part.frames, 0, part.byteLength)
      frames.update(bytes)
      for (const f of readFrames(bytes)) {
        const t = f.raw ? 'raw' : (JSON.parse(decoder.decode(f.payload)) as { t: string }).t
        records[t] = (records[t] ?? 0) + 1
        let h = types.get(t)
        if (h === undefined) {
          h = createHash('sha256')
          types.set(t, h)
        }
        h.update(f.payload)
      }
    }
    rest.update(
      JSON.stringify({ ...p, parts: undefined }, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)),
    )
  }
  const byType: Record<string, string> = {}
  for (const [t, h] of [...types].sort(([a], [b]) => a.localeCompare(b))) byType[t] = hash(h)
  return { records, frames: hash(frames), rest: hash(rest), byType }
}

describe('a worker probe on a draft-14 session', () => {
  it('posts the same at raised detail', async () => {
    expect(await output({ seconds: 30, level: 'headers+sizes' })).toEqual({
      records: { 'conn-open': 5, ctrl: 6, hdr: 3207, raw: 6 },
      frames: '2112e0fc0d594653',
      rest: 'ace4f884bb277530',
      byType: {
        'conn-open': 'ba083878bfc7fbab',
        ctrl: 'f02c5bb30a769b8b',
        hdr: '9e842eb08efc807e',
        raw: '510bbae4ef8c55b8',
      },
    })
  })

  it('posts the same with a dump every trigger cooldown, the ring wrapped', async () => {
    expect(await output({ seconds: 100, level: 'baseline', stallEveryMs: 30_000 })).toEqual({
      records: { 'conn-open': 5, ctrl: 6, flight: 19, hdr: 7293, raw: 6 },
      frames: '685fac2f93fbc4a2',
      rest: 'ca45705f16961a82',
      byType: {
        'conn-open': 'ba083878bfc7fbab',
        ctrl: 'f02c5bb30a769b8b',
        flight: 'acfdd6cc4bd5ce10',
        hdr: '77498ab72ea56ac4',
        raw: '510bbae4ef8c55b8',
      },
    })
  })

  it('posts the same in 1 KB reads, at headers', async () => {
    expect(await output({ seconds: 20, level: 'headers', chunkBytes: 1024 })).toEqual({
      records: { 'conn-open': 5, ctrl: 6, hdr: 2138, raw: 6 },
      frames: 'b398d4c636d3b726',
      rest: 'ae7270750e77b60f',
      byType: {
        'conn-open': 'ba083878bfc7fbab',
        ctrl: 'f02c5bb30a769b8b',
        hdr: 'a8fbcad7fe71a630',
        raw: '510bbae4ef8c55b8',
      },
    })
  })
})
