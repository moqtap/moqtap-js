/**
 * An outage longer than `storage.quotaBytes` of uploads: bodies past it are let
 * go from memory once IndexedDB holds them, and read back to send in turn.
 * None is dropped.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetDormantForTest, teardownDormant } from '../../api/dormant.js'
import {
  type Chunk,
  type ChunkBackend,
  type ChunkIndexEntry,
  ChunkStore,
  MemoryBackend,
} from '../../flush/index.js'
import type { BatchRecord } from '../../types.js'
import { attempt, init } from '../support/init.js'
import { settle, until } from '../support/settle.js'
import { allRecords, clockProbe, of, recordingFetch } from '../support/uploads.js'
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

/** IndexedDB, as far as the outbox can tell: durable, and counting the reads back. */
class Durable implements ChunkBackend {
  readonly durable = true
  reads = 0
  private readonly _m = new MemoryBackend()
  loadIndex(): Promise<ChunkIndexEntry[]> {
    return this._m.loadIndex()
  }
  put(entry: ChunkIndexEntry, chunk: Chunk): Promise<void> {
    return this._m.put(entry, chunk)
  }
  get(key: string): Promise<Chunk | undefined> {
    this.reads += 1
    return this._m.get(key)
  }
  remove(key: string): Promise<void> {
    return this._m.remove(key)
  }
  close(): void {}
}

/** Text gzip cannot shrink much, so each body keeps its size. */
function noise(n: number): string {
  let s = ''
  while (s.length < n) s += Math.random().toString(36).slice(2)
  return s.slice(0, n)
}

describe('the outbox past storage.quotaBytes during an outage', () => {
  it('lets stored bodies go from memory, reads them back in turn, and drops none', async () => {
    let release = (): void => {}
    const outage = new Promise<void>((r) => {
      release = r
    })
    const { posts, impl: answer } = recordingFetch()
    const impl = (async (url: string, req: RequestInit) => {
      const clock = clockProbe(url)
      if (clock !== undefined) return clock
      await outage
      return answer(url, req)
    }) as unknown as typeof fetch

    const backend = new Durable()
    const store = await ChunkStore.open('db', { backend })
    const c = init(
      {
        apiKey: 'pk_test',
        endpoint: 'https://ingest.test/v1/ingest',
        // The smallest there is: eight thresholds, 256 KB.
        storage: { quotaBytes: 0 },
      },
      { persist: true, store, noLifecycleListeners: true, locks: null, fetchImpl: impl },
    )
    const wt = attempt('https://relay.test/w')
    await wt.open('moqt-20')
    await settle(5)

    // About 1 MB of bodies, four times what memory holds.
    for (let i = 0; i < 32; i++) {
      c.annotate(`held-${i}`, noise(32 * 1024))
      void c.flush()
      await settle(2)
    }
    await settle(10)
    expect(store.chunks).toBeGreaterThanOrEqual(32)

    release()
    await until(async () => of(await allRecords(posts), 'note').length >= 32)
    await c.end()

    const all = await allRecords(posts)
    expect(of(all, 'note').map((r) => (r as { name: string }).name)).toEqual(
      Array.from({ length: 32 }, (_, i) => `held-${i}`),
    )
    const seqs = (of(all, 'batch') as BatchRecord[]).map((b) => b.seq)
    expect(seqs).toEqual(seqs.map((_, i) => i))
    expect(backend.reads).toBeGreaterThan(0)
    expect(store.evictedFifo).toBe(0)
  })
})
