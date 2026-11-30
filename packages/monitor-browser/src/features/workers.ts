/**
 * Linked workers, the page's half: `linkWorker()`, the handshake, the frames
 * each probe forwards, and the worker that goes silent or is terminated.
 *
 * One set of links serves the page load. Every handler reads the runtime
 * that owns the links at the time of the call, so a link made while the page
 * waits for its first `WebTransport` follows it into the recording runtime
 * without touching the customer's worker.
 */

import type { LinkOwner, LinksHost, WorkerLinks, WorkersFeature } from '../api/features.js'
import {
  type CallMessage,
  CONN_SPACE,
  type ConnNote,
  envelope,
  type ForwardMessage,
  HEARTBEAT_MS,
  type LinkedMessage,
  linkMessage,
  type PageMessage,
  SILENCE_MS,
} from '../api/link.js'
import type { ConnectionSnapshot, ConnectionState } from '../api/realm.js'
import type { LinkEvent, MessageTarget } from '../api/session.js'
import type { Mono } from '../types.js'

/** One `linkWorker()` call. */
interface Link {
  readonly id: string
  readonly target: MessageTarget
  state: 'waiting' | 'linked' | 'timeout' | 'silent' | 'gone'
  port: MessagePort | null
  lastHeard: Mono
  ready: boolean
  /** Records the probe reported dropped, cumulative. */
  dropped: number
  /** The probe's last forward this page has taken in, by its `seq`. */
  seq: number
  /** Its open connections as of the last forward. */
  conns: readonly ConnectionSnapshot[]
  /** Connections the page reported closed on the worker's behalf. */
  readonly closed: Set<string>
  /** The worker's `performance.timeOrigin`, from its hello. */
  origin: number
  /** `terminate()` was called on it: gone for good, whatever arrives after. */
  terminated: boolean
  /** It reported an overrun after its last forward: it has nothing more to send. */
  overran: boolean
  /** Its hello said it answers the page's last call. */
  answersLast: boolean
  timeout: unknown
  onHello: ((e: LinkEvent) => void) | undefined
}

/** The probes asked for their last forward that have not answered it. */
interface LastWait {
  readonly pending: Set<Link>
  done(): void
}

class Links implements WorkerLinks {
  private readonly _host: LinksHost
  private _owner: LinkOwner
  private readonly _links: Link[] = []
  private _timer: unknown
  private _last: LastWait | null = null
  private _lastDone: Promise<void> | null = null

  constructor(host: LinksHost, owner: LinkOwner) {
    this._host = host
    this._owner = owner
  }

  /**
   * Answer `target`'s hello, and report the link either way.
   *
   * Not automatic, and that is a security decision rather than an omission:
   * the page cannot enumerate its workers, and a `message` listener on the
   * page's own global would also hear cross-origin `postMessage` from any frame
   * or opener. So the customer names the target, and only it is answered.
   *
   * `hello` is one the target sent before the session was running, heard on
   * its behalf.
   */
  link(target: MessageTarget, hello?: LinkEvent): void {
    if (this._owner.ended || this._links.some((l) => l.target === target)) return
    const link: Link = {
      id: `w${this._links.length + 1}`,
      target,
      state: 'waiting',
      port: null,
      lastHeard: this._host.clock.now(),
      ready: false,
      dropped: 0,
      seq: 0,
      conns: [],
      closed: new Set(),
      origin: 0,
      terminated: false,
      overran: false,
      answersLast: false,
      timeout: undefined,
      onHello: undefined,
    }
    this._links.push(link)
    link.timeout = this._host.timer(() => {
      if (link.state !== 'waiting' || this._owner.ended) return
      link.state = 'timeout'
      this._owner.writeLink(link.id, 'timeout')
    }, this._owner.config.limits.linkTimeoutMs)
    this._wrapTerminate(link)
    const onHello = (e: LinkEvent): void => {
      const m = linkMessage(e.data)
      if (m === null || m.t !== 'hello' || typeof m.timeOrigin !== 'number') return
      if (link.port === null) link.answersLast = m.last === true
      this._answer(link, m.timeOrigin)
      if (m.recorder === false && link.port !== null) this._owner.recorderMissing()
    }
    link.onHello = onHello
    try {
      target.addEventListener('message', onHello)
      target.start?.()
    } catch (err) {
      this._host.onError(err)
    }
    this._startTimer()
    if (hello !== undefined) onHello(hello)
  }

  connections(): ConnectionState[] {
    const out: ConnectionState[] = []
    for (const l of this._links) for (const s of l.conns) out.push(s.conn)
    return out
  }

  dropped(): number {
    let n = 0
    for (const l of this._links) n += l.dropped
    return n
  }

  closeForwarded(cause: 'page-end' | 'stopped'): void {
    for (const l of this._links) this._closeForwarded(l, cause)
  }

  broadcast(m: PageMessage): void {
    for (const l of this._links) {
      if (l.port === null) continue
      try {
        l.port.postMessage(envelope(m))
      } catch (err) {
        this._host.onError(err)
      }
    }
  }

  lastForwards(ms: number): Promise<void> | null {
    if (this._last !== null) return this._lastDone
    const asked = this._links.filter(
      (l) =>
        l.port !== null && l.state === 'linked' && l.answersLast && !l.terminated && !l.overran,
    )
    if (asked.length === 0) return null
    this._lastDone = new Promise<void>((resolve) => {
      let handle: unknown
      const wait: LastWait = {
        pending: new Set(asked),
        done: () => {
          if (this._last !== wait) return
          this._last = null
          this._host.cancel(handle)
          resolve()
        },
      }
      this._last = wait
      handle = this._host.timer(wait.done, ms)
      for (const l of asked) {
        try {
          l.port?.postMessage(envelope<PageMessage>({ t: 'forward', last: true }))
        } catch (err) {
          this._host.onError(err)
          this._answered(l)
        }
      }
    })
    return this._lastDone
  }

  /** `link` will forward nothing more before the page ends. */
  private _answered(link: Link): void {
    const w = this._last
    if (w === null || !w.pending.delete(link)) return
    if (w.pending.size === 0) w.done()
  }

  linked(): number {
    let n = 0
    for (const l of this._links) if (l.port !== null && !l.terminated) n++
    return n
  }

  tellRoom(): void {
    for (const l of this._links) this._tellRoom(l)
  }

  /**
   * What `link`'s flight dumps may take, as of the forwards it has taken in.
   * A body admitted mid-forward is in the room already while the forward is
   * not yet in `seq`, so the probe counts it twice: never once too few.
   */
  private _tellRoom(link: Link): void {
    if (link.port === null || link.terminated) return
    try {
      link.port.postMessage(
        envelope<PageMessage>({ t: 'room', bytes: this._owner.room(), upTo: link.seq }),
      )
    } catch (err) {
      this._host.onError(err)
    }
  }

  /**
   * The session began. Every link, gone ones included, reports into its
   * recording runtime from now: a worker silent past the limit is linked
   * again when it speaks, and the ids `w1, w2 …` stay unique in the page.
   */
  adopt(owner: LinkOwner): void {
    this._owner = owner
    this._host.cancel(this._timer)
    this._timer = undefined
    const now = this._host.clock.now()
    for (const link of this._links) {
      link.conns = []
      link.closed.clear()
      link.ready = false
      link.lastHeard = now
      if (link.state === 'linked' || link.state === 'timeout' || link.state === 'silent') {
        owner.writeLink(link.id, link.state)
      }
      try {
        link.port?.postMessage(
          envelope<PageMessage>({
            t: 'session',
            sessionId: owner.config.sessionId,
            instanceId: owner.instanceId,
            level: owner.level,
            ...(owner.capped ? { capped: true as const } : {}),
            base: owner.armed ? undefined : owner.base(link.origin),
          }),
        )
      } catch (err) {
        this._host.onError(err)
      }
    }
    if (!owner.armed && this._links.length > 0) this._startTimer()
    this.tellRoom()
  }

  teardown(): void {
    this._host.cancel(this._timer)
    this._timer = undefined
    for (const l of this._links) {
      this._host.cancel(l.timeout)
      if (l.onHello !== undefined) l.target.removeEventListener?.('message', l.onHello)
      l.port?.close()
    }
  }

  private _answer(link: Link, workerTimeOrigin: number): void {
    const owner = this._owner
    if (owner.ended || link.port !== null) return
    let channel: MessageChannel
    try {
      channel = new MessageChannel()
    } catch (err) {
      this._host.onError(err)
      return
    }
    const port = channel.port1
    link.port = port
    link.origin = workerTimeOrigin
    port.onmessage = (e: MessageEvent) => this._fromProbe(link, e.data)
    const config = owner.config
    const linked: LinkedMessage = {
      t: 'linked',
      sessionId: config.sessionId,
      instanceId: owner.instanceId,
      base: owner.armed ? undefined : owner.base(workerTimeOrigin),
      mono: owner.monoBase(workerTimeOrigin),
      connBase: (this._links.indexOf(link) + 1) * CONN_SPACE,
      level: owner.level,
      ...(owner.capped ? { capped: true as const } : {}),
      room: owner.room(),
      config: {
        metrics: config.metrics,
        flightRecorder: config.flightRecorder,
        limits: config.limits,
        privacy: config.privacy,
        upload: config.upload,
        context: owner.context(),
      },
    }
    try {
      link.target.postMessage(envelope(linked), [channel.port2])
    } catch (err) {
      this._host.onError(err)
      return
    }
    this._heard(link)
    // One more probe shares the room.
    this.tellRoom()
  }

  private _fromProbe(link: Link, data: unknown): void {
    const owner = this._owner
    if (owner.ended) return
    const m = linkMessage(data) as (ForwardMessage | CallMessage) | null
    if (m === null) return
    try {
      // Before the session begins, all a probe says that matters is that its
      // worker attempted a connection.
      if (owner.armed) {
        if (m.t === 'open') owner.begin()
        return
      }
      this._heard(link)
      switch (m.t) {
        case 'fwd':
          this._forwarded(link, m)
          return
        case 'annotate':
          owner.annotate(m.name, m.data, m.conn)
          return
        case 'observe':
          owner.observe(m.name, m.value, m.labels)
          return
        case 'escalate':
          owner.escalate(m.level, m.reason)
          return
        case 'resolve':
          owner.resolve(m.reason)
          return
        case 'trigger':
          owner.trigger(m.kind, m.at, m.key)
          return
        case 'overrun':
          link.overran = true
          owner.overrun(m.at, m.signal)
          return
      }
    } catch (err) {
      this._host.onError(err)
    }
  }

  /**
   * A probe spoke: it is linked, and alive. A message a terminated worker
   * posted before it died is still taken, but does not bring the link back.
   */
  private _heard(link: Link): void {
    link.lastHeard = this._host.clock.now()
    if (link.state === 'linked' || link.terminated) return
    link.state = 'linked'
    this._owner.writeLink(link.id, 'linked')
  }

  private _forwarded(link: Link, m: ForwardMessage): void {
    const owner = this._owner
    link.dropped = Math.max(link.dropped, m.dropped)
    const closed = m.rollups ?? []
    const frames = m.parts !== undefined && m.n > 0
    const runs = m.runs
    if (closed.length > 0 || frames || runs !== undefined) owner.ensureSetup()
    for (const r of closed) owner.json(r)
    // Closed since the last forward, some never shown in `conns`.
    let brief = m.closed ?? []
    let gone: number[] = []
    if (!link.terminated) {
      const before = link.conns
      // A connection the page closed for a worker it counted gone stays closed.
      link.conns = m.conns.filter((s) => !link.closed.has(s.conn.id))
      const open = new Set(link.conns.map((s) => s.conn.id))
      gone = before.filter((s) => !open.has(s.conn.id)).map((s) => s.conn.c)
      owner.noteConns([...link.conns.map(noteOf), ...brief], [])
    } else {
      // A dead worker's last frames can name connections the page never listed.
      brief = [...m.conns.filter((s) => !link.closed.has(s.conn.id)).map(noteOf), ...brief]
      owner.noteConns(brief, [])
    }
    if (m.ready && !link.ready) {
      link.ready = true
      owner.connReady()
    }
    if (runs !== undefined) owner.absorbRuns(runs)
    if (m.parts !== undefined && frames) {
      for (const part of m.parts) {
        owner.append(new Uint8Array(part.frames, 0, part.byteLength), part.n, part.cs)
      }
    }
    // Closed once its last records are in: a seal on the way must still list it.
    if (gone.length > 0 || brief.length > 0) {
      owner.noteConns([], [...gone, ...brief.map((k) => k.c)])
      owner.connClosed()
    }
    if (m.brk === true) owner.clockBreak()
    if (typeof m.seq === 'number' && m.seq > link.seq) link.seq = m.seq
    if (m.closing === true) {
      link.terminated = true
      this._workerGone(link)
    } else this._tellRoom(link)
    if (m.last === true) this._answered(link)
  }

  /**
   * No message for {@link SILENCE_MS}: stated, and nothing more. Its
   * connections keep no end; if it speaks again it is linked again.
   */
  private _silent(link: Link): void {
    if (this._owner.ended) return
    link.state = 'silent'
    this._owner.writeLink(link.id, 'silent')
  }

  /**
   * The page called `terminate()`, or the worker `self.close()`: its open
   * connections are reported closed. What it observed after its last forward
   * is lost, and nothing stands in for it: the runs' counters show the gap.
   */
  private _workerGone(link: Link): void {
    const owner = this._owner
    this._answered(link)
    if ((link.state !== 'linked' && link.state !== 'silent') || owner.ended) return
    link.state = 'gone'
    owner.writeLink(link.id, 'gone')
    this._closeForwarded(link, 'worker-gone')
    link.conns = []
    owner.connClosed()
  }

  /** Report a link's open connections closed, from its last forward. */
  private _closeForwarded(link: Link, cause: 'worker-gone' | 'page-end' | 'stopped'): void {
    const owner = this._owner
    const atUs = owner.nowUs()
    const gone: number[] = []
    for (const s of link.conns) {
      if (s.conn.state === 'closed') continue
      link.closed.add(s.conn.id)
      gone.push(s.conn.c)
      // Recording stopped with the transport open: its end is not known.
      if (cause === 'stopped') continue
      owner.json({
        t: 'conn-close',
        v: 2,
        c: s.conn.c,
        conn: s.conn.id,
        at_us: atUs,
        cause,
        counters: s.counters,
      })
    }
    if (gone.length > 0) owner.noteConns([], gone)
  }

  /**
   * Notice `terminate()` on this one `Worker` object the moment it is called,
   * without touching `Worker.prototype`. A call that bypasses the instance —
   * `Worker.prototype.terminate.call(w)` — is caught by the silence check.
   */
  private _wrapTerminate(link: Link): void {
    const w = link.target as { terminate?: unknown }
    const original = w.terminate
    if (typeof original !== 'function') return
    const gone = (): void => {
      link.terminated = true
      this._workerGone(link)
    }
    try {
      w.terminate = function terminate(this: unknown, ...args: unknown[]): unknown {
        try {
          gone()
        } catch {
          // Reporting never stands between the page and its own call.
        }
        return (original as (...a: unknown[]) => unknown).apply(this, args)
      }
    } catch (err) {
      this._host.onError(err)
    }
  }

  private _startTimer(): void {
    if (this._timer !== undefined) return
    const run = (): void => {
      if (this._owner.ended) {
        this._timer = undefined
        return
      }
      const now = this._host.clock.now()
      for (const l of this._links) {
        if (l.state === 'linked' && now - l.lastHeard > SILENCE_MS) this._silent(l)
      }
      this._timer = this._host.timer(run, HEARTBEAT_MS)
    }
    this._timer = this._host.timer(run, HEARTBEAT_MS)
  }
}

const noteOf = (s: ConnectionSnapshot): ConnNote => ({
  c: s.conn.c,
  draft: s.conn.draft,
  relay: s.relay,
})

export const workers: WorkersFeature = {
  feature: 'workers',
  create: (host: LinksHost, owner: LinkOwner): WorkerLinks => new Links(host, owner),
  hold(target, onError) {
    let hello: LinkEvent | undefined
    const early = (e: LinkEvent): void => {
      if (linkMessage(e.data)?.t === 'hello') hello = e
    }
    try {
      target.addEventListener('message', early)
      target.start?.()
    } catch (err) {
      onError(err)
    }
    return () => {
      target.removeEventListener?.('message', early)
      return hello
    }
  },
}
