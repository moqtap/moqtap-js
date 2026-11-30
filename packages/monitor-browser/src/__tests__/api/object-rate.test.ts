/**
 * The realm's objects per second, the release pacer's pressure signal, is a
 * rate whether or not control frames arrive: its one-second window moves on
 * objects alone.
 */

import { describe, expect, it } from 'vitest'
import { buildOf } from '../../api/compose.js'
import { resolveConfig } from '../../api/config.js'
import { RealmObserver } from '../../api/realm.js'
import { draft20 } from '../../drafts/draft20/decoder.js'
import type { Mono } from '../../types.js'
import { publishBytes, subgroupBytes } from '../decode/vectors.js'

const SESSION = 's1'

function rig(): { realm: RealmObserver; flow(from: Mono, to: Mono, everyMs: number): void } {
  const build = buildOf({ drafts: [draft20], features: [] })
  const config = resolveConfig({ apiKey: 'pk_test', endpoint: 'https://ingest.test/v1/ingest' })
  const realm = new RealmObserver({
    realm: 'page',
    config,
    hook: { installed: true, setObserver() {}, uninstall() {} },
    drafts: build.drafts,
    originMono: 0,
    clock: { now: () => 0, wall: () => 1_700_000_000_000 },
    host: {
      sink: { json() {}, raw() {}, pendingBytes: 0 },
      level: () => 'baseline',
      onTrigger() {},
      onConnReady() {},
      onConnClosed() {},
      onOverrun() {},
      onPressure() {},
      onBytes() {},
      flush() {},
      dumpRoom: () => Number.POSITIVE_INFINITY,
      onError: (err) => {
        throw err
      },
    },
  })
  realm.start()
  realm.onSessionOpen({
    id: SESSION,
    url: 'https://relay.test/moq',
    anchor: { originMono: 0, originWall: 1_700_000_000_000 },
  })
  realm.onSessionProtocol(SESSION, 'moqt-20', 0)
  // One control frame, at the start, and none after.
  realm.onStreamData({
    sessionId: SESSION,
    streamId: 1,
    direction: 'rx',
    bidi: true,
    control: true,
    at: 0,
    data: publishBytes(0n, 1n),
  })
  let stream = 2
  return {
    realm,
    flow(from, to, everyMs) {
      for (let at = from; at < to; at += everyMs) {
        const id = stream++
        realm.onStreamData({
          sessionId: SESSION,
          streamId: id,
          direction: 'rx',
          bidi: false,
          control: false,
          at,
          data: subgroupBytes({ alias: 1n, group: BigInt(at), objects: [{ id: 0n, bytes: 8 }] }),
        })
        realm.onStreamClose(SESSION, id, at)
      }
    },
  }
}

describe('objects per second', () => {
  it('resets without control traffic', () => {
    const r = rig()
    r.flow(10, 5_010, 40)
    // 25 objects a second, every second, not the 125 seen since the last control frame.
    expect(r.realm.objectRate).toBe(25)
    r.flow(5_010, 8_010, 20)
    expect(r.realm.objectRate).toBe(50)
  })
})
