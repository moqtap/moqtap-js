/**
 * What a realm observes has no count or rate limit: every transport, every
 * control frame at any rate. What it cannot hold before a connection's draft
 * is known is counted.
 */

import { describe, expect, it } from 'vitest'
import { buildOf } from '../../api/compose.js'
import { resolveConfig } from '../../api/config.js'
import { RealmObserver } from '../../api/realm.js'
import { draft20 } from '../../drafts/draft20/decoder.js'
import type { EnvelopeRecord } from '../../types.js'
import { publishBytes } from '../decode/vectors.js'

function rig(over: Record<string, unknown> = {}) {
  const build = buildOf({ drafts: [draft20], features: [] })
  const config = resolveConfig({
    apiKey: 'pk_test',
    endpoint: 'https://ingest.test/v1/ingest',
    ...over,
  })
  const records: EnvelopeRecord[] = []
  const realm = new RealmObserver({
    realm: 'page',
    config,
    hook: { installed: true, setObserver() {}, uninstall() {} },
    drafts: build.drafts,
    originMono: 0,
    clock: { now: () => 0, wall: () => 1_700_000_000_000 },
    host: {
      sink: { json: (r) => records.push(r), raw() {}, pendingBytes: 0 },
      level: () => 'baseline',
      onTrigger() {},
      onConnReady() {},
      onConnClosed() {},
      onPressure() {},
      onBytes() {},
      flush() {},
      onError: (err) => {
        throw err
      },
    },
  })
  realm.start()
  const open = (id: string, protocol?: string): void => {
    realm.onSessionOpen({
      id,
      url: 'https://relay.test/moq',
      anchor: { originMono: 0, originWall: 1_700_000_000_000 },
    })
    if (protocol !== undefined) realm.onSessionProtocol(id, protocol, 0)
  }
  return { realm, records, open }
}

describe('a realm with no caps', () => {
  it('observes every one of 32 concurrent transports', () => {
    const { realm, records, open } = rig()
    for (let i = 0; i < 32; i++) open(`s${i}`, 'moqt-20')
    const opened = new Set(records.filter((r) => r.t === 'conn-open').map((r) => r.conn))
    expect(opened.size).toBe(32)
    expect(realm.snapshots()).toHaveLength(32)
    expect(realm.counters().bucketsRefused).toBe(0)
  })

  it('records every control frame of 20,000 in one second, and keeps observing', () => {
    const { realm, records, open } = rig()
    open('s1', 'moqt-20')
    const frame = publishBytes(0n, 1n)
    for (let i = 0; i < 20_000; i++) {
      realm.onStreamData({
        sessionId: 's1',
        streamId: 1,
        direction: 'rx',
        bidi: true,
        control: true,
        at: i / 20,
        data: frame,
      })
    }
    expect(records.filter((r) => r.t === 'ctrl')).toHaveLength(20_000)
    expect(realm.halted).toBe(false)
    expect(realm.counters()).not.toHaveProperty('overrunSignal')
  })

  it('counts datagrams that arrive before the draft is known past the pre-draft buffer', () => {
    const { realm, open } = rig({ limits: { dormantRingBytes: 1024 } })
    open('s1')
    for (let i = 0; i < 20; i++) {
      realm.onDatagram({ sessionId: 's1', direction: 'rx', at: i, data: new Uint8Array(100) })
    }
    expect(realm.droppedRecords).toBe(10)
    expect(realm.counters().sampledTypes).toContain('pre-draft-bytes')
  })
})
