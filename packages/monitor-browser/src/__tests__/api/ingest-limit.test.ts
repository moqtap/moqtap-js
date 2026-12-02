/**
 * Every body the page sends fits what ingest takes, so none is refused for
 * its size: with records that barely compress, and with no compressor at all.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetDormantForTest, teardownDormant } from '../../api/dormant.js'
import { INGEST_MAX_BYTES } from '../../flush/index.js'
import type { BatchRecord, EnvelopeRecord } from '../../types.js'
import { subscribeBytes } from '../decode/vectors.js'
import { attempt, init } from '../support/init.js'
import { settle } from '../support/settle.js'
import { allRecords, of, recordingFetch } from '../support/uploads.js'
import { MockWebTransport } from '../transport/mocks.js'

const g = globalThis as unknown as Record<string, unknown>
let originalWT: unknown
let originalCS: unknown

beforeEach(() => {
  originalWT = g.WebTransport
  originalCS = g.CompressionStream
  MockWebTransport.instances = []
  g.WebTransport = MockWebTransport
})

afterEach(() => {
  teardownDormant()
  resetDormantForTest()
  g.WebTransport = originalWT
  g.CompressionStream = originalCS
})

const FRAMES = 600
const quiet = { noLifecycleListeners: true, mintSessionId: () => 'sess-fixed' } as const

/** A track name of `n` characters that gzip barely shrinks: two UTF-8 bytes each, from a seeded generator. */
function noise(seed: number, n: number): string {
  let x = seed * 2654435761 + 1
  let s = ''
  for (let i = 0; i < n; i += 1) {
    x = (x * 1103515245 + 12345) >>> 0
    s += String.fromCharCode(0x100 + ((x >>> 16) % 0x700))
  }
  return s
}

/** `n` SUBSCRIBEs with long, noisy track names on one control stream, read by the page. */
async function burst(wt: MockWebTransport, n: number): Promise<void> {
  const frames = Array.from({ length: n }, (_, i) => subscribeBytes(BigInt(2 * i), noise(i, 1500)))
  const q = wt.incomingBidirectionalStreams.getReader()
  const stream = wt.deliverBidiStream(frames)
  stream.inbound.close()
  const arrived = await q.read()
  const reader = (arrived.value as { readable: ReadableStream<Uint8Array> }).readable.getReader()
  while (!(await reader.read()).done) {}
  q.releaseLock()
}

function expectNoGaps(records: readonly EnvelopeRecord[]): void {
  const rseqs = records
    .map((r) => (r as { rseq?: number }).rseq)
    .filter((n): n is number => n !== undefined)
    .sort((a, b) => a - b)
  expect(rseqs).toEqual(rseqs.map((_, i) => i))
}

async function run(): Promise<{ sizes: number[]; all: EnvelopeRecord[] }> {
  const { posts, impl } = recordingFetch()
  const c = init(
    { apiKey: 'pk_test', endpoint: 'https://ingest.test/v1/ingest' },
    { ...quiet, persist: false, locks: null, fetchImpl: impl },
  )
  const wt = attempt()
  await wt.open('moqt-20')
  await settle(5)
  await burst(wt, FRAMES)
  await settle(20)
  await c.end()
  return { sizes: posts.map((p) => p.body.byteLength), all: await allRecords(posts) }
}

describe('a burst of control messages that barely compress', () => {
  it('goes up in bodies no larger than ingest takes, losing nothing', async () => {
    const { sizes, all } = await run()
    expect(Math.max(...sizes)).toBeLessThanOrEqual(INGEST_MAX_BYTES)
    expect(sizes.length).toBeGreaterThan(5)
    expect(of(all, 'ctrl').length).toBe(FRAMES)
    expectNoGaps(all)
    const seqs = (of(all, 'batch') as BatchRecord[]).map((b) => b.seq)
    expect(seqs).toEqual(seqs.map((_, i) => i))
  })

  it('does the same on a page with no compressor', async () => {
    g.CompressionStream = undefined
    const { sizes, all } = await run()
    expect(Math.max(...sizes)).toBeLessThanOrEqual(INGEST_MAX_BYTES)
    expect(of(all, 'ctrl').length).toBe(FRAMES)
    expectNoGaps(all)
  })
})
