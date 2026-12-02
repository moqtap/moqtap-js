/**
 * At baseline the buffer is weighed by what it costs gzipped: a fast control
 * plane seals a body per threshold compressed, not per threshold raw, and
 * every record still arrives, numbered without a gap, in bodies stored before
 * they are sent, so a page that dies leaves them to the next page load.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetDormantForTest, teardownDormant } from '../../api/dormant.js'
import { sha256Hex } from '../../envelope/index.js'
import {
  type Chunk,
  type ChunkBackend,
  type ChunkIndexEntry,
  ChunkStore,
  type LockManagerLike,
  MemoryBackend,
} from '../../flush/index.js'
import type { BatchRecord, EnvelopeRecord } from '../../types.js'
import { subscribeBytes } from '../decode/vectors.js'
import { attempt, init } from '../support/init.js'
import { settle, until } from '../support/settle.js'
import {
  afterPreamble,
  allRecords,
  clockProbe,
  framesOf,
  of,
  type Post,
  preambleOf,
  recordingFetch,
} from '../support/uploads.js'
import { MockWebTransport } from '../transport/mocks.js'

const g = globalThis as unknown as Record<string, unknown>
let originalWT: unknown

beforeEach(() => {
  originalWT = g.WebTransport
  MockWebTransport.instances = []
  g.WebTransport = MockWebTransport
})

afterEach(() => {
  teardownDormant()
  resetDormantForTest()
  g.WebTransport = originalWT
})

const THRESHOLD = 4096
const FRAMES = 3000
const quiet = { noLifecycleListeners: true, mintSessionId: () => 'sess-fixed' } as const

/** IndexedDB, as far as the runtime can tell. */
class Durable implements ChunkBackend {
  readonly durable = true
  private readonly _m = new MemoryBackend()
  loadIndex(): Promise<ChunkIndexEntry[]> {
    return this._m.loadIndex()
  }
  put(entry: ChunkIndexEntry, chunk: Chunk): Promise<void> {
    return this._m.put(entry, chunk)
  }
  get(key: string): Promise<Chunk | undefined> {
    return this._m.get(key)
  }
  remove(key: string): Promise<void> {
    return this._m.remove(key)
  }
  close(): void {}
}

/** Web Locks with no other page load holding a lock. */
function freeLocks(): LockManagerLike {
  const held = new Set<string>()
  return {
    request(name: string, callback: (lock: unknown) => Promise<unknown> | unknown) {
      held.add(name)
      return Promise.resolve(callback({ name })).finally(() => held.delete(name))
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  }
}

/** `n` SUBSCRIBEs on one control stream, read by the page. */
async function burst(wt: MockWebTransport, n: number): Promise<void> {
  const frames = Array.from({ length: n }, (_, i) => subscribeBytes(BigInt(2 * i), `t${i}`))
  const q = wt.incomingBidirectionalStreams.getReader()
  const stream = wt.deliverBidiStream(frames)
  stream.inbound.close()
  const arrived = await q.read()
  const reader = (arrived.value as { readable: ReadableStream<Uint8Array> }).readable.getReader()
  while (!(await reader.read()).done) {}
  q.releaseLock()
}

async function rawBytes(posts: readonly Post[]): Promise<number> {
  let n = 0
  for (const p of posts) {
    for (const f of await framesOf(p.body)) n += 4 + f.payload.byteLength
  }
  return n
}

/** The rseqs of `records`, which must be every number from 0 up. */
function expectNoGaps(records: readonly EnvelopeRecord[]): void {
  const rseqs = records
    .map((r) => (r as { rseq?: number }).rseq)
    .filter((n): n is number => n !== undefined)
    .sort((a, b) => a - b)
  expect(rseqs).toEqual(rseqs.map((_, i) => i))
}

describe('a fast control plane at baseline', () => {
  it('seals a body per threshold gzipped, in order, losing nothing', async () => {
    const { posts, impl } = recordingFetch()
    const c = init(
      {
        apiKey: 'pk_test',
        endpoint: 'https://ingest.test/v1/ingest',
        upload: { byteThreshold: THRESHOLD },
      },
      { ...quiet, persist: false, locks: null, fetchImpl: impl },
    )
    const wt = attempt()
    await wt.open('moqt-20')
    await settle(5)
    await burst(wt, FRAMES)
    await settle(20)
    await c.end()

    const all = await allRecords(posts)
    expect(of(all, 'ctrl').length).toBe(FRAMES)
    expect(of(all, 'batch').every((b) => b.lvl === 'baseline')).toBe(true)
    expectNoGaps(all)
    const seqs = (of(all, 'batch') as BatchRecord[]).map((b) => b.seq)
    expect(seqs).toEqual(seqs.map((_, i) => i))
    // Weighed raw, every THRESHOLD bytes would be a body.
    expect(posts.length * 4).toBeLessThan((await rawBytes(posts)) / THRESHOLD)
    for (const p of posts) {
      expect(afterPreamble(p.body).byteLength).toBeLessThanOrEqual(2 * THRESHOLD + 1024)
    }
  })

  it('still sends the first body at once', async () => {
    const { posts, impl } = recordingFetch()
    const c = init(
      {
        apiKey: 'pk_test',
        endpoint: 'https://ingest.test/v1/ingest',
        upload: { byteThreshold: THRESHOLD },
      },
      { ...quiet, persist: false, locks: null, fetchImpl: impl },
    )
    const wt = attempt()
    await wt.open('moqt-20')
    await burst(wt, FRAMES)
    await until(() => posts.length > 0)
    expect(preambleOf((posts[0] as Post).body).seal.seq).toBe(0)
    await c.end()
  })

  it('stores each body before sending it, so a page that dies leaves them to the next', async () => {
    // Page one: ingest never answers, and the page dies without ending.
    const backend = new Durable()
    const first = await ChunkStore.open('db', { backend })
    const never = (async (url: string) =>
      clockProbe(url) ?? new Promise<Response>(() => {})) as unknown as typeof fetch
    let sent = 0
    const counting = (async (url: string, req: RequestInit) => {
      if (clockProbe(url) === undefined) {
        sent += 1
        // Nothing goes out that is not stored first.
        const ik = new URL(url).searchParams.get('ik') as string
        expect(first.has(ik)).toBe(true)
      }
      return never(url, req)
    }) as unknown as typeof fetch
    const dead = init(
      {
        apiKey: 'pk_test',
        endpoint: 'https://ingest.test/v1/ingest',
        upload: { byteThreshold: THRESHOLD },
      },
      { ...quiet, persist: true, store: first, locks: null, fetchImpl: counting },
    )
    const wt = attempt()
    await wt.open('moqt-20')
    await burst(wt, FRAMES)
    await until(() => first.chunks >= 3 && sent > 0)
    // Dies once every body it sealed is stored: one sealed and not yet
    // stored is what a crash may lose.
    for (let was = -1; first.chunks !== was; ) {
      was = first.chunks
      await settle(20, 20)
    }
    const deadId = dead.ids().instanceId
    const stored = first.backlog({
      endpoint: 'https://ingest.test/v1/ingest',
      keyHash: sha256Hex('pk_test'),
    })
    expect(stored.length).toBeGreaterThanOrEqual(3)
    // Gone: its hook and timers with it, without an end or a pagehide.
    teardownDormant()
    resetDormantForTest()

    // Page two, on the same origin.
    const { posts, impl } = recordingFetch()
    const next = init(
      { apiKey: 'pk_test', endpoint: 'https://ingest.test/v1/ingest' },
      {
        ...quiet,
        persist: true,
        store: await ChunkStore.open('db', { backend }),
        locks: freeLocks(),
        fetchImpl: impl,
      },
    )
    attempt()
    await until(() => posts.some((p) => new URL(p.url).searchParams.get('i') === deadId))
    await settle(20)
    const swept = posts.filter((p) => new URL(p.url).searchParams.get('i') === deadId)
    const seqs = swept.map((p) => preambleOf(p.body).seal.seq).sort((a, b) => a - b)
    expect(seqs).toEqual(seqs.map((_, i) => i))
    expect(seqs.length).toBeGreaterThanOrEqual(stored.length)
    const records = await allRecords(swept)
    expectNoGaps(records)
    expect(of(records, 'ctrl').length).toBeGreaterThan(0)
    await next.end()
  })
})
