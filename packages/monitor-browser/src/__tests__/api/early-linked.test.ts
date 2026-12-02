/**
 * A linked worker whose page has not begun its session yet holds its
 * transports' control plane until the page answers, however much arrives
 * before it does: the page is sure to take it or release it.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveConfig } from '../../api/config.js'
import { resetDormantForTest, teardownDormant } from '../../api/dormant.js'
import { EARLY_CONTROL_CONNECTION_BYTES } from '../../api/early.js'
import {
  envelope,
  type ForwardMessage,
  type ForwardPart,
  type LinkedMessage,
  linkMessage,
} from '../../api/link.js'
import { ProbeRuntime } from '../../api/probe.js'
import { readFrames } from '../../envelope/index.js'
import { installWebTransportHook } from '../../transport/index.js'
import type { EnvelopeRecord } from '../../types.js'
import { subscribeBytes } from '../decode/vectors.js'
import { workerBuild } from '../support/init.js'
import { settle } from '../support/settle.js'
import { MockWebTransport } from '../transport/mocks.js'

beforeEach(() => {
  MockWebTransport.instances = []
})

afterEach(() => {
  teardownDormant()
  resetDormantForTest()
})

function records(parts: readonly ForwardPart[]): EnvelopeRecord[] {
  const out: EnvelopeRecord[] = []
  const decoder = new TextDecoder()
  for (const p of parts) {
    for (const f of readFrames(new Uint8Array(p.frames, 0, p.byteLength))) {
      if (!f.raw) out.push(JSON.parse(decoder.decode(f.payload)) as EnvelopeRecord)
    }
  }
  return out
}

describe('a linked worker before its page’s session begins', () => {
  it('holds every control frame past the early bound and records them all once the page answers', async () => {
    const forwards: ForwardMessage[] = []
    const calls: string[] = []
    let onmessage: ((e: MessageEvent) => void) | undefined
    const port = {
      postMessage: (m: unknown) => {
        const f = linkMessage(m)
        if (f?.t === 'fwd') forwards.push(f as unknown as ForwardMessage)
        else if (f !== null) calls.push(f.t)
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
    // The page is armed: no clock base yet.
    const linked: LinkedMessage = {
      t: 'linked',
      sessionId: 'sess',
      instanceId: 'inst',
      base: undefined,
      mono: 0,
      connBase: 1 << 20,
      level: 'baseline',
      room: Number.MAX_SAFE_INTEGER,
      config: { metrics, flightRecorder, limits, privacy, upload, context },
    }
    const realm: { WebTransport?: unknown } = { WebTransport: MockWebTransport }
    const hook = installWebTransportHook(realm, null)
    const probe = new ProbeRuntime(linked, port, hook, workerBuild, {
      setTimer: () => 0,
      clearTimer: () => {},
    })
    probe.start()

    const wt = new (realm.WebTransport as new (u: string) => MockWebTransport)(
      'https://relay.test/w',
    )
    await wt.open('moqt-20')
    await settle(5)
    expect(calls).toContain('open')

    // Four times the early bound, before the page answers.
    const frames: Uint8Array[] = []
    let bytes = 0
    while (bytes <= 4 * EARLY_CONTROL_CONNECTION_BYTES) {
      const f = subscribeBytes(BigInt(2 * frames.length))
      frames.push(f)
      bytes += f.byteLength
    }
    const n = frames.length
    const burst = new Uint8Array(bytes)
    let at = 0
    for (const f of frames) {
      burst.set(f, at)
      at += f.byteLength
    }
    const bidi = await wt.createBidirectionalStream()
    await bidi.writable.getWriter().write(burst)
    await settle(5)
    expect(forwards).toEqual([])

    onmessage?.({
      data: envelope({
        t: 'session',
        sessionId: 'sess',
        instanceId: 'inst',
        level: 'baseline',
        base: 0,
      }),
    } as MessageEvent)
    await settle(5)
    onmessage?.({ data: envelope({ t: 'forward' }) } as MessageEvent)
    await settle(5)

    const all = forwards.flatMap((f) => records(f.parts ?? []))
    expect(all.filter((r) => r.t === 'ctrl').length).toBeGreaterThanOrEqual(n)
    expect(Math.max(0, ...forwards.map((f) => f.dropped))).toBe(0)
    onmessage?.({ data: envelope({ t: 'unlinked' }) } as MessageEvent)
  })
})
