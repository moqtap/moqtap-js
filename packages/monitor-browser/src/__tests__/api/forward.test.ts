/**
 * What a probe hands its page: its frames as they are, once and in order, its
 * runs and marks with times on the page's clock, and its closed rollups.
 * A run still open at a forward is continued by the next forward's.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveConfig } from '../../api/config.js'
import { resetDormantForTest, teardownDormant } from '../../api/dormant.js'
import {
  envelope,
  type ForwardMessage,
  type ForwardPart,
  type LinkedMessage,
  linkMessage,
} from '../../api/link.js'
import { ProbeRuntime } from '../../api/probe.js'
import { readFrames } from '../../envelope/index.js'
import { RunRecorder } from '../../rollup/runs.js'
import { installWebTransportHook } from '../../transport/index.js'
import type { ClockSource, DetailLevel, EnvelopeRecord } from '../../types.js'
import { subgroupBytes, subscribeBytes } from '../decode/vectors.js'
import { workerBuild } from '../support/init.js'
import { settle } from '../support/settle.js'
import { MockWebTransport } from '../transport/mocks.js'

interface Harness {
  readonly forwards: ForwardMessage[]
  readonly errors: unknown[]
  /** Deliver `objects` objects of group `group` on the probe's transport. */
  send(group: number, objects: number): Promise<void>
  /** As {@link send}, leaving the stream open; the result ends it with FIN. */
  sendOpen(group: number, objects: number): Promise<() => Promise<void>>
  /** Write `frame` on a request stream the probe's worker opened. */
  write(frame: Uint8Array): Promise<void>
  forward(): void
  /** The page's `forward` with `last`, as `end()` sends it. */
  last(): void
  /** The page's detail level, as the page announces it. */
  level(level: DetailLevel): void
  /** The page's next session began, its clock where this one's was. */
  session(): void
  /** Close the rollup interval, as the probe's metrics timer does. */
  tick(): void
  stop(): void
}

async function harness(
  level: DetailLevel = 'headers+sizes',
  clock?: ClockSource,
  /** The hook stamps chunks on `clock` too, as the dormant hook and the probe share one. */
  shared = false,
): Promise<Harness> {
  const forwards: ForwardMessage[] = []
  const errors: unknown[] = []
  let onmessage: ((e: MessageEvent) => void) | undefined
  const port = {
    postMessage: (m: unknown) => {
      const f = linkMessage(m)
      if (f?.t === 'fwd') forwards.push(f as unknown as ForwardMessage)
    },
    set onmessage(f: (e: MessageEvent) => void) {
      onmessage = f
    },
    close: () => {},
  } as unknown as MessagePort
  const { metrics, flightRecorder, limits, privacy, upload, context } = resolveConfig({
    apiKey: 'pk_test',
    endpoint: 'https://ingest.test/v1/ingest',
  })
  const linked: LinkedMessage = {
    t: 'linked',
    sessionId: 'sess',
    instanceId: 'inst',
    base: 0,
    mono: 0,
    connBase: 1 << 20,
    level,
    room: 8 * 1024 * 1024,
    config: { metrics, flightRecorder, limits, privacy, upload, context },
  }
  const realm: { WebTransport?: unknown } = { WebTransport: MockWebTransport }
  const hook = installWebTransportHook(realm, null, shared && clock ? { clock } : {})
  // The probe's own timers never fire here: the test runs each one it needs.
  const timers: { fn: () => void; ms: number }[] = []
  const probe = new ProbeRuntime(linked, port, hook, workerBuild, {
    ...(clock !== undefined ? { clock } : {}),
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    clearTimer: () => {},
    onInternalError: (e) => errors.push(e),
  })
  probe.start()
  const wt = new (realm.WebTransport as new (u: string) => MockWebTransport)('https://relay.test/w')
  await wt.open('moqt-20')
  await settle(5)
  // The connection's own records went at once; each test reads what follows.
  forwards.length = 0
  const uni = wt.incomingUnidirectionalStreams.getReader()
  return {
    forwards,
    errors,
    async send(group, n) {
      const objects = Array.from({ length: n }, (_, i) => ({ id: BigInt(i), bytes: 1 }))
      const src = wt.deliverUniStream([subgroupBytes({ alias: 4n, group: BigInt(group), objects })])
      src.close()
      const arrived = await uni.read()
      const reader = (arrived.value as ReadableStream<Uint8Array>).getReader()
      for (;;) if ((await reader.read()).done) break
      await settle(2)
    },
    async sendOpen(group, n) {
      const objects = Array.from({ length: n }, (_, i) => ({ id: BigInt(i), bytes: 1 }))
      const src = wt.deliverUniStream([subgroupBytes({ alias: 4n, group: BigInt(group), objects })])
      const arrived = await uni.read()
      const reader = (arrived.value as ReadableStream<Uint8Array>).getReader()
      await reader.read()
      await settle(2)
      return async () => {
        src.close()
        for (;;) if ((await reader.read()).done) break
        await settle(2)
      }
    },
    async write(frame) {
      const bidi = await wt.createBidirectionalStream()
      await bidi.writable.getWriter().write(frame)
    },
    forward: () => onmessage?.({ data: envelope({ t: 'forward' }) } as MessageEvent),
    last: () => onmessage?.({ data: envelope({ t: 'forward', last: true }) } as MessageEvent),
    level: (level) => onmessage?.({ data: envelope({ t: 'level', level }) } as MessageEvent),
    session: () =>
      onmessage?.({
        data: envelope({ t: 'session', sessionId: 'sess-2', instanceId: 'inst', level, base: 0 }),
      } as MessageEvent),
    tick: () => timers.find((t) => t.ms === metrics.intervalMs)?.fn(),
    stop: () => onmessage?.({ data: envelope({ t: 'unlinked' }) } as MessageEvent),
  }
}

/** The records in a forward's parts, in order, reading the stand-in compressor's output as it is. */
function records(parts: readonly ForwardPart[]): EnvelopeRecord[] {
  const out: EnvelopeRecord[] = []
  const decoder = new TextDecoder()
  for (const p of parts) {
    const bytes = new Uint8Array(p.frames, 0, p.byteLength)
    for (const f of readFrames(bytes)) {
      if (!f.raw) out.push(JSON.parse(decoder.decode(f.payload)) as EnvelopeRecord)
    }
  }
  return out
}

const hdrGroups = (all: readonly EnvelopeRecord[]): string[] =>
  all.flatMap((r) => (r.t === 'hdr' ? [r.group] : []))

beforeEach(() => {
  MockWebTransport.instances = []
})

afterEach(() => {
  teardownDormant()
  resetDormantForTest()
})

describe('a probe’s frames', () => {
  it('forwards what it holds when a burst reaches its cap within one task, dropping nothing', async () => {
    const h = await harness()
    // 40,000 headers in one chunk: past the probe's 4 MiB before the task ends.
    await h.send(0, 40_000)
    h.forward()
    const all = h.forwards.flatMap((f) => records(f.parts ?? []))
    expect(hdrGroups(all)).toHaveLength(40_000)
    expect(h.forwards.filter((f) => (f.parts?.length ?? 0) > 0).length).toBeGreaterThan(1)
    expect(Math.max(...h.forwards.map((f) => f.dropped))).toBe(0)
    expect(h.errors).toEqual([])
    h.stop()
  }, 60_000)

  it('forwards frames as they are, in parts the page takes at baseline, every one in order', async () => {
    const h = await harness()
    for (let group = 0; group < 8; group += 1) await h.send(group, 100)
    h.forward()
    await settle(20)
    h.stop()

    for (const f of h.forwards) {
      const parts = f.parts ?? []
      for (const p of parts) expect(p.byteLength).toBeLessThanOrEqual(8 * 32 * 1024)
      expect(parts.reduce((n, p) => n + p.n, 0)).toBe(f.n)
    }
    const parts = h.forwards.flatMap((f) => f.parts ?? [])
    const groups = hdrGroups(records(parts))
    expect(groups).toHaveLength(800)
    expect(groups).toEqual([...groups].sort((a, b) => Number(a) - Number(b)))
  })
})

describe('a probe’s runs', () => {
  it('forwards each group as a run, on its own connection ordinal, with every object', async () => {
    const h = await harness('baseline')
    await h.send(0, 5)
    await h.send(1, 3)
    h.forward()
    await settle(5)
    h.stop()

    const page = new RunRecorder(0)
    for (const f of h.forwards) if (f.runs !== undefined) page.absorb(f.runs)
    const runs = page.take().runs
    expect(runs.map((r) => [r.g, r.n, r.end])).toEqual([
      [0n, 5, 'fin'],
      [1n, 3, 'fin'],
    ])
    expect(runs.every((r) => r.c === 1 << 20 && r.path === 'sub_stream')).toBe(true)
    expect(runs.every((r) => !r.cont)).toBe(true)
  })

  it('forwards a FIN after the forward that took its run, which the page joins to it', async () => {
    const h = await harness('baseline')
    const fin = await h.sendOpen(0, 3)
    h.forward()
    await fin()
    h.forward()
    await settle(5)
    h.stop()

    const pieces = h.forwards.flatMap((f) => (f.runs === undefined ? [] : [f.runs]))
    expect(pieces.map((t) => t.runs.map((r) => [r.n, r.end]))).toEqual([[[3, 'open']], []])
    expect(pieces.map((t) => t.ends.map((e) => [e.g, e.o, e.end]))).toEqual([[], [[0n, 2n, 'fin']]])
    const page = new RunRecorder(0)
    for (const t of pieces) page.absorb(t)
    expect(page.take().runs.map((r) => [r.g, r.n, r.end])).toEqual([[0n, 3, 'fin']])
  })

  it('keeps a connection’s ordinal when the page’s next session begins', async () => {
    const h = await harness('baseline')
    await h.send(0, 1)
    h.forward()
    h.session()
    await settle(5)
    await h.send(1, 1)
    h.forward()
    await settle(5)
    h.stop()

    const runs = h.forwards.flatMap((f) => f.runs?.runs ?? [])
    expect(runs.map((r) => [r.g, r.c])).toEqual([
      [0n, 1 << 20],
      [1n, 1 << 20],
    ])
  })

  it('names its connections with their ordinals and relay paths beside the runs', async () => {
    const h = await harness('baseline')
    await h.send(0, 1)
    h.forward()
    await settle(5)
    h.stop()
    expect(h.forwards[0]?.conns.map((s) => [s.conn.c, s.conn.draft, s.relay])).toEqual([
      [1 << 20, 20, 'https://relay.test/w'],
    ])
  })
})

describe('a probe’s clock', () => {
  it.each([
    ['its own', false],
    ['the hook’s', true],
  ])('on %s clock, forwards what it captured before a break at once, marked, and what came after later', async (_, shared) => {
    let skew = 0
    const clock: ClockSource = {
      now: () => performance.now(),
      wall: () => performance.now() + skew,
    }
    const h = await harness('baseline', clock, shared)
    await h.send(0, 2)
    // Suspended: the monotonic clock stood still while wall time went on.
    skew = 60_000
    await h.send(1, 2)
    h.forward()
    await settle(5)
    h.stop()

    const marked = h.forwards.filter((f) => f.brk === true)
    expect(marked).toHaveLength(1)
    const upTo = h.forwards.slice(0, h.forwards.indexOf(marked[0]!) + 1)
    expect(upTo.flatMap((f) => f.runs?.runs.map((r) => r.g) ?? [])).toEqual([0n])
    const after = h.forwards.slice(h.forwards.indexOf(marked[0]!) + 1)
    expect(after.flatMap((f) => f.runs?.runs.map((r) => r.g) ?? [])).toEqual([1n])
  })

  it('on the hook’s clock, checks a chunk at the time the hook stamped it', async () => {
    let reads = 0
    const clock: ClockSource = {
      now: () => {
        reads++
        return performance.now()
      },
      wall: () => Date.now(),
    }
    const h = await harness('baseline', clock, true)
    // The first object names the connection's role, a record the probe forwards at once.
    await h.send(0, 3)
    reads = 0
    await h.send(1, 3)
    h.stop()
    // The hook's stamps on the stream's arrival, its one chunk and its end, and none for the check.
    expect(reads).toBe(3)
  })
})

describe('a probe’s rollups', () => {
  it('hands the page each closed interval beside the frames rather than in them', async () => {
    const h = await harness()
    await h.send(0, 3)
    h.tick()
    h.forward()
    await settle(5)
    h.stop()

    const all = records(h.forwards.flatMap((x) => x.parts ?? []))
    expect(all.filter((r) => r.t === 'rollup')).toEqual([])
    const f = h.forwards.find((x) => x.rollups !== undefined)
    expect(f?.rollups?.map((r) => r.tracks.map((t) => t.key.d))).toEqual([['rx']])
    expect(f?.conns[0]).not.toHaveProperty('rollup')
  })
})

/** Microtasks only: whatever is posted by now was posted in the task that wrote it. */
const endOfTask = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe('a probe’s forwards at the end of a task', () => {
  it('a control frame written right before terminate() reaches the page', async () => {
    const h = await harness('baseline')
    await h.send(0, 3)
    h.forwards.length = 0
    await h.send(1, 2)
    // Objects wait for the interval, whose timer this harness never runs.
    expect(h.forwards).toEqual([])
    await h.write(subscribeBytes(9n))
    await endOfTask()
    h.stop()

    expect(h.forwards).toHaveLength(1)
    const sent = records(h.forwards[0]?.parts ?? []).filter((r) => r.t === 'ctrl')
    expect(sent).toEqual([expect.objectContaining({ dir: 'tx' })])
    // The objects that were waiting go with it.
    expect(h.forwards[0]?.runs?.runs.map((r) => [r.g, r.n])).toEqual([[1n, 2]])
  })

  it('forwards a closed rollup interval at once, and a stream that ends with FIN only on the interval', async () => {
    const h = await harness('baseline')
    await h.send(0, 3)
    h.forwards.length = 0
    await h.send(1, 3)
    await endOfTask()
    expect(h.forwards).toEqual([])
    h.tick()
    await endOfTask()
    h.stop()
    expect(h.forwards).toHaveLength(1)
    expect(h.forwards[0]?.rollups).toHaveLength(1)
  })

  it('answers the page’s last call with a forward even when it holds nothing', async () => {
    const h = await harness('baseline')
    await endOfTask()
    h.forwards.length = 0
    h.last()
    h.stop()
    expect(h.forwards).toEqual([expect.objectContaining({ last: true, n: 0 })])
  })
})

describe('a probe whose worker calls self.close()', () => {
  it('forwards everything first, says it is closing, then lets the worker close', async () => {
    const g = globalThis as { close?: unknown }
    const closed: number[] = []
    g.close = () => closed.push(1)
    try {
      const h = await harness('baseline')
      await h.send(0, 3)
      h.forwards.length = 0
      await h.send(1, 2)
      ;(g.close as () => void)()
      expect(closed).toEqual([1])
      expect(h.forwards).toHaveLength(1)
      expect(h.forwards[0]).toMatchObject({ closing: true })
      expect(h.forwards[0]?.runs?.runs.map((r) => [r.g, r.n])).toEqual([[1n, 2]])
      // Nothing after: the worker is gone.
      h.forward()
      expect(h.forwards).toHaveLength(1)
    } finally {
      delete g.close
    }
  })
})
