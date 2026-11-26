/**
 * Every connection a record names is declared in its body's `conn[]`, and no
 * body declares more than a body may, when connections open and fail between
 * two seals in the page or a linked worker, as reconnect attempts do.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetDormantForTest, teardownDormant } from '../../api/dormant.js'
import { CONN_SPACE, FORWARD_INTERVAL_MS } from '../../api/link.js'
import { initWorkerWith } from '../../api/worker.js'
import { MAX_BODY_CONNS } from '../../flush/emitter.js'
import type { BatchRecord } from '../../types.js'
import { compressing } from '../support/gzip-busy.js'
import { init, workerBuild } from '../support/init.js'
import { factsOf } from '../support/runs.js'
import { type Post, recordingFetch, recordsOf } from '../support/uploads.js'
import { virtualTime } from '../support/virtual-time.js'
import { MockWebTransport } from '../transport/mocks.js'

vi.mock('../../envelope/gzip.js', async (original) =>
  (await import('../support/gzip-busy.js')).meteredGzip(original),
)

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

async function openPage(realm: 'page' | 'worker', maxConcurrentTransports?: number) {
  const vt = virtualTime(compressing)
  const { posts, impl } = recordingFetch()
  const c = init(
    {
      apiKey: 'pk_test',
      endpoint: 'https://ingest.test/v1/ingest',
      ...(maxConcurrentTransports !== undefined ? { limits: { maxConcurrentTransports } } : {}),
    },
    {
      persist: false,
      locks: null,
      fetchImpl: impl,
      noLifecycleListeners: true,
      timeOrigin: 0,
      ...vt.ports,
    },
  )
  await vt.advanceTo(0)
  if (realm === 'worker') {
    const channel = new MessageChannel()
    c.linkWorker(channel.port1)
    await vt.advanceTo(0)
    const probe = initWorkerWith(workerBuild, channel.port2, { timeOrigin: 0, ...vt.ports })
    expect(await probe.linked).toBe(true)
  }
  const open = (path: string) =>
    new (g.WebTransport as new (u: string) => MockWebTransport)(`https://relay.test/${path}`)
  const wt = open('moq')
  await wt.open('moqt-20')
  await vt.advanceTo(vt.now + FORWARD_INTERVAL_MS)
  return { vt, posts, c, wt, open }
}

/** Open `n` transports that fail before they are ready, all inside one forward interval. */
async function failing(p: Awaited<ReturnType<typeof openPage>>, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const wt = p.open(`retry-${i}`)
    wt.failToOpen(new Error('refused'))
    await p.vt.advanceTo(p.vt.now)
  }
}

/** Every body declares each connection its records name, and no more than a body may. */
async function expectDeclared(posts: readonly Post[]): Promise<Set<number>> {
  const named = new Set<number>()
  for (const [i, p] of posts.entries()) {
    const records = await recordsOf(p.body)
    const batch = records[0] as BatchRecord
    const listed = new Set(batch.conn.map((x) => x.c))
    expect(listed.size, `body ${i} conn[]`).toBeLessThanOrEqual(MAX_BODY_CONNS)
    const facts = await factsOf(p.body)
    const cs = [
      ...facts.runs.map((r) => r.c),
      ...facts.marks.map((m) => m.c),
      ...facts.ends.map((e) => e.c),
      ...facts.bw.map((b) => b.c),
      ...facts.runEnds.map((e) => e.c),
      ...records.slice(1).flatMap((r) => {
        const c = (r as { c?: unknown }).c
        return typeof c === 'number' ? [c] : []
      }),
    ]
    for (const c of cs) {
      expect(listed.has(c), `body ${i} declares c ${c}`).toBe(true)
      named.add(c)
    }
  }
  return named
}

describe('connections named in a body are declared in it', () => {
  for (const realm of ['page', 'worker'] as const) {
    it(`declares attempts that open and fail between two seals, from the ${realm}`, async () => {
      const p = await openPage(realm)
      await failing(p, 3)
      await p.vt.advanceTo(p.vt.now + 2 * FORWARD_INTERVAL_MS)
      await p.c.flush()
      const named = await expectDeclared(p.posts)
      expect(named.size).toBe(4)
      if (realm === 'worker') for (const c of named) expect(c).toBeGreaterThanOrEqual(CONN_SPACE)
    })

    it(`splits a body rather than omit a declaration past ${MAX_BODY_CONNS} connections, from the ${realm}`, async () => {
      const p = await openPage(realm)
      await failing(p, MAX_BODY_CONNS + 6)
      await p.vt.advanceTo(p.vt.now + 2 * FORWARD_INTERVAL_MS)
      await p.c.flush()
      const named = await expectDeclared(p.posts)
      expect(named.size).toBe(MAX_BODY_CONNS + 7)
    })

    it(`splits a body when more than ${MAX_BODY_CONNS} connections open at once, from the ${realm}`, async () => {
      const p = await openPage(realm, 2 * MAX_BODY_CONNS)
      for (let i = 0; i < MAX_BODY_CONNS + 6; i++) p.open(`pending-${i}`)
      await p.vt.advanceTo(p.vt.now + 2 * FORWARD_INTERVAL_MS)
      await p.c.flush()
      const named = await expectDeclared(p.posts)
      expect(named.size).toBe(MAX_BODY_CONNS + 7)
    })
  }
})
