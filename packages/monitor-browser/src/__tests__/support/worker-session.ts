/**
 * A draft-14 playback session through a worker's probe, on virtual time, in
 * the shape of a player's MoQ worker. 1080p60 video, one subgroup
 * stream per 2 s group with ~11 KB objects, and ~47 audio objects a second of
 * ~350 B, one stream each: about 107 objects a second. Each object is read in
 * chunks of at most `chunkBytes`. The flight recorder is armed with
 * `stall: { afterMs: 500 }` and `cadence: { multiple: 2, minSamples: 20 }`.
 *
 * The transport is a stand-in whose reads resolve at once, so what a run
 * costs beyond an unhooked one is the monitor's. The clock reads the platform
 * clock on every call, for its cost, and returns virtual time.
 */

import * as d14 from '@moqtap/codec/draft14'
import { workerBuildOf } from '../../api/compose.js'
import { resolveConfig } from '../../api/config.js'
import { envelope, type ForwardMessage, type LinkedMessage, linkMessage } from '../../api/link.js'
import { ProbeRuntime } from '../../api/probe.js'
import { draft14 } from '../../drafts/draft14/decoder.js'
import { flightRecorder } from '../../features/flight-recorder.js'
import { installWebTransportHook } from '../../transport/index.js'
import type { ClockSource, DetailLevel } from '../../types.js'

export interface SessionOptions {
  readonly seconds: number
  readonly chunkBytes?: number
  /** The level the page holds the probe at; a trigger raises it to `headers` for 15 s. */
  readonly level?: DetailLevel
  /** Once every this many ms, hold the arrivals of a 600 ms window until it ends: a stall per trigger cooldown. */
  readonly stallEveryMs?: number
  /** Without the hook: the stand-in transport read directly. */
  readonly unhooked?: boolean
  /** Called with the ms of platform time each flight-recorder fire took: re-parse and dump. */
  readonly onFire?: (ms: number) => void
}

export interface SessionResult {
  readonly objects: number
  readonly reads: number
  /** Every message the probe posted its page, in order. */
  readonly posts: readonly Record<string, unknown>[]
  readonly errors: readonly unknown[]
}

const VIDEO_ALIAS = 1n
const AUDIO_ALIAS = 2n
const VIDEO_MS = 1000 / 60
const AUDIO_MS = 1024 / 48
const GOP = 120
const STALL_MS = 600
const WINDOW_MS = 15_000

const hex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16))
const CLIENT_SETUP = hex('20001202c0000000ff00000dc0000000ff00000e00')
const SERVER_SETUP = hex('210009c0000000ff00000e00')

/** Deterministic: the same session on every run. */
function prng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function varint(v: number): number[] {
  if (v < 0x40) return [v]
  if (v < 0x4000) return [0x40 | (v >> 8), v & 0xff]
  return [0x80 | ((v >>> 24) & 0x3f), (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]
}

/** A subgroup header, type 0x14 (draft-14 Section 10.4.2): explicit Subgroup ID, no extensions. */
function header(alias: bigint, group: number): number[] {
  return [0x14, ...varint(Number(alias)), ...varint(group), 0, 0x80]
}

function objectBytes(delta: number, size: number, fill: number): Uint8Array {
  const head = [...varint(delta), ...varint(size)]
  const out = new Uint8Array(head.length + size)
  out.set(head, 0)
  out.fill(fill, head.length)
  return out
}

class FakeReader {
  readonly q: Uint8Array[] = []
  read(): Promise<{ done: boolean; value?: unknown }> {
    const v = this.q.shift()
    return Promise.resolve(
      v === undefined ? { done: true, value: undefined } : { done: false, value: v },
    )
  }
  releaseLock(): void {}
  cancel(): Promise<void> {
    return Promise.resolve()
  }
}

class FakeReadable {
  readonly reader = new FakeReader()
  getReader(): FakeReader {
    return this.reader
  }
}

class FakeQueue {
  readonly q: unknown[] = []
  readonly reader = {
    read: (): Promise<{ done: boolean; value?: unknown }> =>
      Promise.resolve({ done: false, value: this.q.shift() }),
    releaseLock: () => {},
  }
  getReader(): FakeQueue['reader'] {
    return this.reader
  }
}

class FakeWritable {
  getWriter(): {
    write: (c: unknown) => Promise<void>
    releaseLock: () => void
    desiredSize: number
  } {
    return { write: () => Promise.resolve(), releaseLock: () => {}, desiredSize: 1 }
  }
}

class FakeTransport {
  readonly protocol = ''
  readonly ready = Promise.resolve()
  readonly closed = new Promise<never>(() => {})
  readonly incomingUnidirectionalStreams = new FakeQueue()
  readonly incomingBidirectionalStreams = new FakeQueue()
  readonly datagrams = {}
  constructor(readonly url: string) {}
  createBidirectionalStream(): Promise<{ readable: FakeReadable; writable: FakeWritable }> {
    return Promise.resolve({ readable: new FakeReadable(), writable: new FakeWritable() })
  }
  close(): void {}
}

interface Arrival {
  readonly at: number
  readonly stream: number
  readonly bytes: Uint8Array | null
}

const built = new Map<string, { list: Arrival[]; objects: number }>()

/** Every chunk of the session in arrival order; `bytes: null` is the stream's FIN. Built once per shape. */
function arrivals(o: SessionOptions): { list: Arrival[]; objects: number } {
  const id = `${o.seconds}:${o.chunkBytes}:${o.stallEveryMs}`
  const done = built.get(id)
  if (done !== undefined) return done
  const rnd = prng(14)
  const chunk = o.chunkBytes ?? 2048
  const endMs = o.seconds * 1000
  const held = (t: number): number => {
    const every = o.stallEveryMs
    if (every === undefined) return t
    const start = Math.floor(t / every) * every + every / 2
    return t >= start && t < start + STALL_MS ? start + STALL_MS : t
  }
  const list: Arrival[] = []
  let stream = 0
  let objects = 0
  const object = (sid: number, t: number, bytes: Uint8Array): void => {
    const at = held(t)
    for (let i = 0, k = 0; i < bytes.length; i += chunk, k++) {
      list.push({ at: at + k * 0.25, stream: sid, bytes: bytes.subarray(i, i + chunk) })
    }
    objects++
  }
  for (let g = 0; g * GOP * VIDEO_MS < endMs; g++) {
    const sid = stream++
    let last = 0
    for (let i = 0; i < GOP; i++) {
      const t = (g * GOP + i) * VIDEO_MS
      if (t >= endMs) break
      const size = (i === 0 ? 60_000 : 10_000) + Math.floor(rnd() * 2_000)
      const body = objectBytes(0, size, i & 0xff)
      object(sid, t, i === 0 ? Uint8Array.of(...header(VIDEO_ALIAS, g), ...body) : body)
      last = held(t) + 1
    }
    list.push({ at: last, stream: sid, bytes: null })
  }
  for (let g = 0; g * AUDIO_MS < endMs; g++) {
    const sid = stream++
    const t = g * AUDIO_MS
    const size = 300 + Math.floor(rnd() * 100)
    object(sid, t, Uint8Array.of(...header(AUDIO_ALIAS, g), ...objectBytes(0, size, 0x41)))
    list.push({ at: held(t) + 0.5, stream: sid, bytes: null })
  }
  list.sort((a, b) => a.at - b.at || a.stream - b.stream)
  built.set(id, { list, objects })
  return { list, objects }
}

/** Run one session to its end and return what the probe posted. */
export async function runSession(o: SessionOptions): Promise<SessionResult> {
  let vt = 0
  const perf = globalThis.performance
  const clock: ClockSource = {
    now: () => {
      perf.now()
      return vt
    },
    wall: () => {
      Date.now()
      return 1_800_000_000_000 + Math.floor(vt)
    },
  }
  const timers: { at: number; fn: () => void; id: number }[] = []
  let timerId = 0
  const setTimer = (fn: () => void, ms: number): unknown => {
    const id = ++timerId
    timers.push({ at: vt + ms, fn, id })
    return id
  }
  const clearTimer = (h: unknown): void => {
    const i = timers.findIndex((t) => t.id === h)
    if (i >= 0) timers.splice(i, 1)
  }

  const posts: Record<string, unknown>[] = []
  const errors: unknown[] = []
  const inbox: unknown[] = []
  let onmessage: ((e: MessageEvent) => void) | undefined
  const base = o.level ?? 'baseline'
  let lowerAt = Number.POSITIVE_INFINITY
  const port = {
    postMessage: (m: unknown) => {
      const f = linkMessage(m)
      if (f === null) return
      posts.push(f)
      if (f.t === 'fwd') {
        inbox.push(
          envelope({
            t: 'room',
            bytes: 8 * 1024 * 1024,
            upTo: (f as unknown as ForwardMessage).seq,
          }),
        )
      } else if (f.t === 'trigger' && base === 'baseline') {
        lowerAt = vt + WINDOW_MS
      }
    },
    set onmessage(f: (e: MessageEvent) => void) {
      onmessage = f
    },
    close: () => {},
  } as unknown as MessagePort
  const deliver = (): void => {
    while (inbox.length > 0) onmessage?.({ data: inbox.shift() } as MessageEvent)
  }

  const realm: { WebTransport?: unknown } = { WebTransport: FakeTransport }
  if (o.unhooked !== true) {
    const {
      metrics,
      flightRecorder: fr,
      limits,
      privacy,
      upload,
      context,
    } = resolveConfig({
      apiKey: 'pk_test',
      endpoint: 'https://ingest.test/v1/ingest',
      flightRecorder: {
        triggers: { stall: { afterMs: 500 }, cadence: { multiple: 2, minSamples: 20 } },
      },
    })
    const linked: LinkedMessage = {
      t: 'linked',
      sessionId: 'sess',
      instanceId: 'inst',
      base: 0,
      mono: 0,
      connBase: 1 << 20,
      level: base,
      room: 8 * 1024 * 1024,
      config: { metrics, flightRecorder: fr, limits, privacy, upload, context },
    }
    let n = 0
    const hook = installWebTransportHook(realm, null, {
      clock,
      sessionId: () => `wt-${n++}`,
      onInternalError: (e) => errors.push(e),
    })
    const onFire = o.onFire
    const recorder: typeof flightRecorder =
      onFire === undefined
        ? flightRecorder
        : {
            ...flightRecorder,
            create(d, ring) {
              const r = flightRecorder.create(d, ring)
              return {
                ...r,
                fire(e) {
                  const t0 = perf.now()
                  r.fire(e)
                  onFire(perf.now() - t0)
                },
              }
            },
          }
    const build = workerBuildOf({ drafts: [draft14], features: [recorder] })
    const probe = new ProbeRuntime(linked, port, hook, build, {
      clock,
      setTimer,
      clearTimer,
      onInternalError: (e) => errors.push(e),
    })
    probe.start()
  }

  const advance = async (to: number): Promise<void> => {
    for (;;) {
      deliver()
      if (lowerAt <= to) {
        vt = Math.max(vt, lowerAt)
        lowerAt = Number.POSITIVE_INFINITY
        onmessage?.({ data: envelope({ t: 'level', level: base }) } as MessageEvent)
        continue
      }
      let next: (typeof timers)[number] | undefined
      for (const t of timers) if (t.at <= to && (next === undefined || t.at < next.at)) next = t
      if (next === undefined) break
      timers.splice(timers.indexOf(next), 1)
      vt = Math.max(vt, next.at)
      next.fn()
      await Promise.resolve()
    }
    vt = Math.max(vt, to)
  }

  const Ctor = realm.WebTransport as new (u: string) => FakeTransport
  const wt = new Ctor('https://relay.test/moq')
  await wt.ready
  await Promise.resolve()
  await Promise.resolve()

  const control = await wt.createBidirectionalStream()
  const writer = control.writable.getWriter()
  const ctl = control.readable.getReader()
  const exchange = async (out: Uint8Array, back: Uint8Array): Promise<void> => {
    await writer.write(out)
    ctl.q.push(back)
    await ctl.read()
  }
  await exchange(CLIENT_SETUP, SERVER_SETUP)
  for (const [rid, name, alias] of [
    [0n, 'video', VIDEO_ALIAS],
    [2n, 'audio', AUDIO_ALIAS],
  ] as const) {
    const sub = d14.encodeMessage({
      type: 'subscribe',
      request_id: rid,
      track_namespace: ['beam', 'live'],
      track_name: name,
      subscriber_priority: 1,
      group_order: 0,
      forward: 1n,
      filter_type: 2n,
      parameters: {},
    } as never)
    const ok = d14.encodeMessage({
      type: 'subscribe_ok',
      request_id: rid,
      track_alias: alias,
      expires: 0n,
      group_order: 1,
      content_exists: 0n,
      parameters: {},
    } as never)
    await exchange(sub, ok)
  }

  const { list, objects } = arrivals(o)
  const uni = wt.incomingUnidirectionalStreams.getReader()
  const open = new Map<number, FakeReader>()
  let reads = 0
  for (const a of list) {
    await advance(a.at)
    let r = open.get(a.stream)
    if (r === undefined) {
      const rs = new FakeReadable()
      wt.incomingUnidirectionalStreams.q.push(rs)
      const got = await uni.read()
      r = (got.value as FakeReadable).getReader()
      open.set(a.stream, r)
    }
    if (a.bytes !== null) r.q.push(a.bytes)
    else open.delete(a.stream)
    await r.read()
    reads++
  }
  await advance(o.seconds * 1000 + 1_000)
  deliver()
  return { objects, reads, posts, errors }
}
