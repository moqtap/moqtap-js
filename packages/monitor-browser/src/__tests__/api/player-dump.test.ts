/**
 * A dump the application asks for: `escalate(level, reason, { dump: true })`
 * on the page dumps every linked worker's recorder as trigger kind `player`,
 * and on a `WorkerProbe` dumps that worker's.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildOf } from '../../api/compose.js'
import { resetDormantForTest, teardownDormant } from '../../api/dormant.js'
import { type Collector, initWith } from '../../api/init.js'
import { initWorkerWith, type WorkerProbe } from '../../api/worker.js'
import { escalation } from '../../features/escalation.js'
import { flightRecorder } from '../../features/flight-recorder.js'
import { workers } from '../../features/workers.js'
import type { CollectorConfig, FlightRecord, TriggerConfig } from '../../types.js'
import { subgroupBytes } from '../decode/vectors.js'
import { attempt, workerBuild } from '../support/init.js'
import { settle, until } from '../support/settle.js'
import { allRecords, of, recordingFetch } from '../support/uploads.js'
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

/** A page that records only what its workers forward, so the worker's hook is the one in this realm. */
const pageBuild = buildOf({ features: [workers, escalation, flightRecorder] })

const quiet = { persist: false, noLifecycleListeners: true, locks: null } as const

const config = (errors: unknown[], triggers: TriggerConfig): CollectorConfig => ({
  apiKey: 'pk_test',
  endpoint: 'https://ingest.test/v1/ingest',
  flightRecorder: { triggers },
  onInternalError: (e) => errors.push(e),
})

interface Linked {
  readonly c: Collector
  readonly probe: WorkerProbe
  readonly posts: ReturnType<typeof recordingFetch>['posts']
  close(): void
}

async function linked(triggers: Parameters<typeof config>[1], errors: unknown[]): Promise<Linked> {
  const { posts, impl } = recordingFetch()
  const channel = new MessageChannel()
  const c = initWith(pageBuild, config(errors, triggers), { ...quiet, fetchImpl: impl })
  c.linkWorker(channel.port1)
  await settle(5)
  const probe = initWorkerWith(workerBuild, channel.port2, { timeOrigin: 0 })
  expect(await probe.linked).toBe(true)
  return {
    c,
    probe,
    posts,
    close: () => {
      channel.port1.close()
      channel.port2.close()
    },
  }
}

/** A worker connection that has delivered `groups` one-object groups. */
async function flowing(
  c: Collector,
  url: string,
  groups: number,
): Promise<ReturnType<typeof attempt>> {
  const before = c.connections().filter((x) => x.realm === 'worker').length
  const wt = attempt(url)
  await wt.open('moqt-20')
  await until(() => c.connections().filter((x) => x.realm === 'worker').length > before, 2_000)
  const uni = wt.incomingUnidirectionalStreams.getReader()
  for (let group = 1; group <= groups; group++) {
    const objects = [{ id: 0n, bytes: 1 }]
    wt.deliverUniStream([subgroupBytes({ alias: 4n, group: BigInt(group), objects })]).close()
    const reader = ((await uni.read()).value as ReadableStream<Uint8Array>).getReader()
    for (;;) if ((await reader.read()).done) break
    await settle(2)
  }
  return wt
}

async function uploaded(l: Linked): Promise<Awaited<ReturnType<typeof allRecords>>> {
  await settle(20)
  await l.c.flush()
  await settle(10)
  await l.c.flush()
  return allRecords(l.posts)
}

describe("the page's escalate with dump", () => {
  it("dumps the worker's ring as player, carrying the stall, at the raised level", async () => {
    const errors: unknown[] = []
    const l = await linked({ player: {} }, errors)
    await flowing(l.c, 'https://relay.test/w', 5)

    l.c.escalate('headers', 'rebuffer', {
      dump: true,
      stall: { bufferAheadS: 0.12345, reason: 'x'.repeat(80) },
    })
    const all = await uploaded(l)
    const flights = of(all, 'flight') as FlightRecord[]
    expect(flights.map((f) => [f.trigger, f.lvl, f.stall])).toEqual([
      ['player', 'headers', { bufferAheadS: 0.123, reason: 'x'.repeat(64) }],
    ])
    expect(flights[0]?.cols.group).toEqual(['1', '2', '3', '4', '5'])
    // The page's own raise opened the window; the worker's fire opened nothing more.
    expect(of(all, 'escalation').map((e) => e.by)).toEqual([{ kind: 'manual', reason: 'rebuffer' }])
    await l.c.end()
    l.close()
    expect(errors).toEqual([])
  })

  it('dumps again only after the cooldown', async () => {
    const errors: unknown[] = []
    const l = await linked({ player: {} }, errors)
    await flowing(l.c, 'https://relay.test/w', 3)

    l.c.escalate('headers', 'one', { dump: true })
    await settle(10)
    l.c.resolve()
    l.c.escalate('headers', 'two', { dump: true })
    const all = await uploaded(l)
    expect(of(all, 'flight')).toHaveLength(1)
    expect(of(all, 'escalation').filter((e) => e.by.kind === 'manual')).toHaveLength(2)
    await l.c.end()
    l.close()
  })

  it('is only the escalate without triggers.player', async () => {
    const errors: unknown[] = []
    const l = await linked({ cadence: { multiple: 1000, minSamples: 1000 } }, errors)
    await flowing(l.c, 'https://relay.test/w', 3)

    l.c.escalate('headers', 'rebuffer', { dump: true })
    const all = await uploaded(l)
    expect(of(all, 'flight')).toEqual([])
    expect(of(all, 'escalation').map((e) => e.by)).toEqual([{ kind: 'manual', reason: 'rebuffer' }])
    await l.c.end()
    l.close()
  })

  it('dumps every open connection, each as its own record', async () => {
    const errors: unknown[] = []
    const l = await linked({ player: {} }, errors)
    await flowing(l.c, 'https://relay.test/a', 2)
    await flowing(l.c, 'https://relay.test/b', 3)

    l.c.escalate('headers', 'rebuffer', { dump: true })
    const all = await uploaded(l)
    const flights = of(all, 'flight') as FlightRecord[]
    expect(flights.map((f) => f.cols.group.length)).toEqual([2, 3])
    expect(new Set(flights.map((f) => f.conn)).size).toBe(2)
    await l.c.end()
    l.close()
  })
})

describe("a WorkerProbe's escalate with dump", () => {
  it('dumps its own ring and raises through the page', async () => {
    const errors: unknown[] = []
    const l = await linked({ player: {} }, errors)
    await flowing(l.c, 'https://relay.test/w', 4)

    l.probe.escalate('headers', 'underflow', { dump: true, stall: { reason: 'underflow' } })
    const all = await uploaded(l)
    const flights = of(all, 'flight') as FlightRecord[]
    expect(flights.map((f) => [f.trigger, f.lvl, f.stall])).toEqual([
      ['player', 'headers', { reason: 'underflow' }],
    ])
    expect(of(all, 'escalation').map((e) => e.by)).toEqual([
      { kind: 'manual', reason: 'underflow' },
    ])
    await l.c.end()
    l.close()
    expect(errors).toEqual([])
  })
})
