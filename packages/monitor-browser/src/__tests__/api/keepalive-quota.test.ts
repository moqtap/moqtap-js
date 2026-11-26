/**
 * Uploads from a hidden page go as keepalive requests, and Chromium releases a
 * keepalive request's share of the document's 64 KiB quota only once its
 * response body has been read to the end. A reply left unread holds its request's share
 * for the life of the page; past the quota every upload fails.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetDormantForTest, teardownDormant } from '../../api/dormant.js'
import { sha256Hex } from '../../envelope/index.js'
import { type Chunk, ChunkStore, MemoryBackend } from '../../flush/index.js'
import { attempt, init } from '../support/init.js'
import { KEEPALIVE_QUOTA_BYTES, keepaliveQuotaFetch } from '../support/keepalive-quota.js'
import { settle, until } from '../support/settle.js'
import { MockWebTransport } from '../transport/mocks.js'

const g = globalThis as unknown as Record<string, unknown>
const doc = g as { document?: { visibilityState: string } | undefined }
let originalWT: unknown
let savedDoc: { visibilityState: string } | undefined

const ENDPOINT = 'https://ingest.test/v1/ingest'
const BODY_BYTES = 20 * 1024

beforeEach(() => {
  originalWT = g.WebTransport
  MockWebTransport.instances = []
  g.WebTransport = MockWebTransport
  savedDoc = doc.document
  doc.document = { visibilityState: 'hidden' }
})

afterEach(() => {
  teardownDormant()
  resetDormantForTest()
  g.WebTransport = originalWT
  doc.document = savedDoc
})

const stored = (seq: number): Chunk => {
  const bytes = new Uint8Array(BODY_BYTES)
  bytes.set([0x4d, 0x51, 0x54, 0x43, 1])
  return {
    sessionId: 'earlier',
    instanceId: 'dead',
    seq,
    idempotencyKey: `key-dead-${seq}`,
    createdWallMs: Date.now() - 10 * 60_000,
    bytes,
    level: 'baseline',
    attempts: 0,
  }
}

const post = (impl: typeof fetch, n: number): Promise<Response> =>
  impl(`${ENDPOINT}?ik=${n}`, { method: 'POST', body: new Uint8Array(BODY_BYTES), keepalive: true })

describe('the keepalive quota fake', () => {
  it('refuses the fourth 20 KiB body while none of the replies has been read', async () => {
    const f = keepaliveQuotaFetch()
    for (let n = 0; n < 3; n += 1) await post(f.impl, n)
    await expect(post(f.impl, 3)).rejects.toThrow(new TypeError('Failed to fetch'))
    expect(f.posts).toHaveLength(3)
    expect(f.inFlight()).toBe(3 * BODY_BYTES)
  })

  it('takes any number of them once each reply is read to the end', async () => {
    const f = keepaliveQuotaFetch()
    for (let n = 0; n < 8; n += 1) await (await post(f.impl, n)).arrayBuffer()
    expect(f.posts).toHaveLength(8)
    expect(f.inFlight()).toBe(0)
    expect(KEEPALIVE_QUOTA_BYTES).toBeLessThan(8 * BODY_BYTES)
  })
})

describe('uploads from a hidden page', () => {
  it('deliver every body in order, past the keepalive quota', async () => {
    const s = await ChunkStore.open('test', 1024 * 1024, { backend: new MemoryBackend() })
    const dest = { endpoint: ENDPOINT, keyHash: sha256Hex('pk_test') }
    for (let seq = 0; seq < 8; seq += 1) await s.put(stored(seq), dest)
    const f = keepaliveQuotaFetch()
    const c = init(
      { apiKey: 'pk_test', endpoint: ENDPOINT },
      {
        persist: false,
        noLifecycleListeners: true,
        locks: null,
        mintSessionId: () => 'sess-fixed',
        store: s,
        fetchImpl: f.impl,
      },
    )
    attempt()
    const swept = (): (string | null)[] =>
      f.posts
        .filter((p) => new URL(p.url).searchParams.get('i') === 'dead')
        .map((p) => new URL(p.url).searchParams.get('ik'))
    await until(() => swept().length === 8 || f.refused > 0)
    await settle()

    expect(swept()).toEqual(Array.from({ length: 8 }, (_, seq) => `key-dead-${seq}`))
    expect(f.refused).toBe(0)
    expect(f.inFlight()).toBe(0)
    await c.discard()
  })
})
