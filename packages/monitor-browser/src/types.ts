/**
 * @moqtap/monitor-browser — the shared contract.
 *
 * The single file every other module imports and nothing imports back. Type-only
 * apart from four frozen constants and two pure helpers, so it can never create
 * a cycle and costs the bundle only those six values.
 *
 * Three things the envelope format leaves open are settled here, because seven
 * modules settling them separately would be seven wire formats:
 *
 *  1. **Frame type discrimination.** The envelope is a bare `[u32 len][payload]`
 *     with JSON and raw frames interleaved and nothing to tell them apart. Bit
 *     31 of the length prefix is the tag: set = raw bytes, clear = JSON. Frame
 *     lengths are `< 2^31` by construction — a batch seals at ~32 KB and a
 *     beacon caps near 64 KB. See {@link FRAME_RAW_FLAG}.
 *  2. **Body self-description.** `sendBeacon` cannot set request headers, so it
 *     can send neither `Content-Encoding: gzip` nor an `Idempotency-Key`. An
 *     8-byte preamble carries the version and a gzip flag, and the first frame
 *     of every body is always a batch record (`envelope/contract.ts`) carrying the key. The
 *     `fetch()` path sets the header too, so ingest need not parse to dedupe.
 *  3. **Trigger config shape.** One object keyed by trigger kind, where absent
 *     means off — which also makes automated mode ship off by default, so a
 *     fresh install cannot generate spend nobody asked for. See
 *     {@link TriggerConfig}.
 *
 * The track-state decision lives here too: the rollup key is the raw number on
 * the wire, tagged with direction and an alias epoch. See {@link BucketKey}.
 * **No track name, namespace, status, reason phrase or lifecycle timestamp
 * appears anywhere in this file, and none may be added** — ingest joins them
 * from the control bytes the baseline already ships.
 *
 * Two constraints on how this package may reach `@moqtap/codec`:
 *
 *  - `trackAliasOf`/`requestIdOf` are reachable only through the root entry,
 *    which statically imports every draft. They must be copied, never
 *    imported; only the per-draft entries `@moqtap/codec/draft07` through
 *    `@moqtap/codec/draft23` may be imported -- never the root or
 *    `@moqtap/codec/session` -- and only through static literal specifiers.
 *  - `MoqtBufferReader` is exported from no public subpath, so
 *    {@link VarintReader} is the collector's own.
 *
 * {@link DraftAdapter} declares hand-rolled header walks rather than wiring the
 * codec's streaming decoders to it, and that is not about decoder quality: no
 * exported codec function reports a header's byte length without materialising
 * the payload, and the hand-rolled walk costs 170-240 ns per object against
 * 11.5-14.4 us. **Do not wire the streaming decoders to it.**
 */

/* ── clocks ───────────────────────────────────────────── */

/**
 * `performance.now()` milliseconds, relative to the session origin
 * ({@link ClockAnchor.originMono}).
 *
 * Stamped at the seam, synchronously, on the page's own data path — not one
 * message-hop later, which is what the extension does and what makes its
 * inter-arrival histograms measure the extension's queue as much as the
 * network.
 */
export type Mono = number

/** `Date.now()` milliseconds. Sent alongside {@link Mono}, never instead of it. */
export type Wall = number

export interface ClockSource {
  /** Monotonic. Never jumps, never corrected. */
  now(): Mono
  /** Wall clock. Sent alongside, reconciled at the edge, never silently corrected. */
  wall(): Wall
}

/**
 * Both clocks at session start. Every later {@link Mono} in the envelope is
 * relative to `originMono`, which is what lets ingest place a session on a
 * fleet timeline without trusting the device's wall clock.
 *
 * A divergence between the two that opens mid-session means the device slept;
 * that is reported as {@link RollupRecord.suspended}, an explanation rather
 * than an error.
 */
export interface ClockAnchor {
  readonly originMono: Mono
  readonly originWall: Wall
}

/* ── identity ───────────────────────────────────── */

/**
 * Who and what a session is. Connections are not here: a session has any
 * number of them, each with its own id on its `conn-open` record.
 */
export interface Identity {
  /**
   * Whoever is at this end — a viewer, a broadcaster, or a service. **NOT
   * hashed**: accepted raw, treated as personal data, retention short.
   */
  readonly actorId?: string
  /**
   * The WebTransport activity of one tab and its linked workers, across its
   * page loads: kept in the tab's `sessionStorage` where it has one, so a
   * reload continues it. Nothing ends it on a timer.
   */
  readonly sessionId: string
  /**
   * One page load's recording. Minted every time, so a reload is a second
   * instance of the same session, with its own upload stream and its own end.
   */
  readonly instanceId: string
  readonly contentId?: string
}

/* ── transport seam ─────────────────────────────── */

/**
 * Which way the bytes were moving at the seam.
 *
 * Free at the interception point, and load-bearing twice: it separates the two
 * track-alias spaces of a bidirectional session (the alias is chosen by the
 * publisher from draft-12 and by the subscriber before it, so the two ends'
 * spaces are distinct but overlapping), and it is half of {@link BucketKey}.
 */
export type Direction = 'tx' | 'rx'

/** Who opened the stream. `local` = this endpoint, `remote` = the peer. */
export type StreamOrigin = 'local' | 'remote'

/**
 * What the collector keeps of the `WebTransport` constructor's options.
 *
 * Deliberately lossy. The certificate hashes are counted, never carried: they
 * are the one field in the options bag with any chance of being sensitive.
 */
export interface WebTransportOptionsInfo {
  readonly protocols?: string[]
  readonly congestionControl?: string
  readonly allowPooling?: boolean
  readonly requireUnreliable?: boolean
  /** Count only — never the hashes themselves. */
  readonly serverCertificateHashes?: number
}

export interface InterceptedSession {
  readonly id: string
  readonly url: string
  readonly anchor: ClockAnchor
  readonly options?: WebTransportOptionsInfo
}

export interface StreamChunk {
  readonly sessionId: string
  /**
   * Synthetic, per-session, assigned by the collector's own registry. **NOT the
   * QUIC stream id** — the WebTransport API never exposes it. Meaningful only
   * within one session's records, which is enough for the
   * `streamId -> pending request` map.
   */
  readonly streamId: number
  readonly direction: Direction
  readonly bidi: boolean
  /**
   * `bidi === true || the stream's FIRST chunk opened af 00`. Sticky per
   * `streamId` — only the first chunk may classify.
   *
   * From draft-17 the control plane is a *pair of unidirectional streams*, so
   * `bidi` alone misfiles the entire control plane as bulk on every draft this
   * package supports. `af 00` is SETUP's type `0x2F00` in MoQT's own varint;
   * `6f 00` is what RFC 9000 would produce, and reading it the wrong way round
   * yields a plausible number rather than an error — which is why getting it
   * wrong is silent.
   */
  readonly control: boolean
  /**
   * **Borrowed view onto the page's own buffer.** Valid only for the duration
   * of this call. Any consumer that retains it must copy: the page may write
   * through the same `ArrayBuffer` on its next frame, and a retained view
   * silently rewrites already-counted history.
   */
  readonly data: Uint8Array
  readonly at: Mono
  /** Only when `HookOptions.captureStacks` is on, which defaults to false. */
  readonly stack?: string
}

export interface DatagramChunk {
  readonly sessionId: string
  readonly direction: Direction
  /** Borrowed view — see {@link StreamChunk.data}. */
  readonly data: Uint8Array
  readonly at: Mono
}

/**
 * Send-side backpressure, sampled at `writer.ready`.
 *
 * The only pressure signal a publish-only session has: the release pacer's
 * input is object arrival rate, and a publisher has none arriving. That
 * fallback is this package's decision rather than the spec's, and is
 * unvalidated.
 */
export interface WriterPressure {
  readonly sessionId: string
  readonly streamId: number
  readonly readyLatencyMs: number
  readonly desiredSize: number | null
  readonly at: Mono
}

/**
 * The seam's callback surface.
 *
 * IMPLEMENTATION CONTRACT: every method runs **synchronously on the page's own
 * data path** — `onStreamData` fires *before* the page's write reaches the
 * transport. An implementation must be a bounded enqueue and nothing else.
 * Parsing, hashing, compression or allocation here is latency the customer's
 * player pays, and the non-interference guarantee is unmeetable by
 * construction if any of it happens on this thread of control.
 *
 * Every method must also be total: a throw here lands in the page's own stack.
 * The hook wraps each call and routes failures to `HookOptions.onInternalError`.
 */
export interface TransportObserver {
  onSessionOpen(s: InterceptedSession): void
  /**
   * The negotiated `session.protocol`, available only after `ready`. `''` when
   * the session was established without one, as every draft before -15 is.
   * `at` is when `ready` resolved, which precedes the call for a session
   * replayed to a new observer.
   */
  onSessionProtocol?(sessionId: string, protocol: string, at?: Mono): void
  /**
   * `info` says how the transport ended: `closed` when its `closed` promise
   * resolved, with the close code and reason the peer or the page gave, and
   * `failed` when `ready` or `closed` rejected.
   */
  onSessionClose(sessionId: string, reason: string, at: Mono, info?: SessionCloseInfo): void
  onStreamOpen?(sessionId: string, streamId: number, bidi: boolean, o: StreamOrigin): void
  onStreamData(c: StreamChunk): void
  onStreamClose(sessionId: string, streamId: number, at: Mono): void
  onStreamError(sessionId: string, streamId: number, error: unknown): void
  /**
   * A stream half was reset: `rx` when the peer reset a stream the page reads,
   * `tx` when the page aborted one it writes. `code` is the application error
   * code RESET_STREAM carries.
   */
  onStreamReset?(sessionId: string, streamId: number, d: Direction, code: number, at: Mono): void
  onDatagram?(c: DatagramChunk): void
  onWriterPressure?(p: WriterPressure): void
  onSendStats?(sessionId: string, streamId: number, bytesAcknowledged: number, at: Mono): void
}

/**
 * Who ended a transport: `client` when the page called `close()`, `relay`
 * when the transport closed cleanly without the page asking, and `local` when
 * it failed without the page asking.
 */
export type CloseBy = 'client' | 'relay' | 'local'

export interface SessionCloseInfo {
  readonly cause: 'closed' | 'failed'
  readonly by?: CloseBy
  readonly code?: number
  readonly reason?: string
}

export interface HookOptions {
  /**
   * `new Error().stack` per bidi write. Default **false**: from draft-17 a bidi
   * stream is per-request, so stacks would be captured on the control plane's
   * hot path for no diagnostic gain.
   */
  readonly captureStacks?: boolean
  /**
   * Default `() => crypto.randomUUID()`. The id of each connection, which
   * ingest keys a connection's rows on, so a collision merges two connections
   * into one. The extension's `Date.now() + counter` form is not good enough
   * for this and is deliberately not carried over.
   */
  readonly sessionId?: () => string
  readonly clock?: ClockSource
  /** Every internal throw lands here. Never into the page. */
  readonly onInternalError?: (err: unknown) => void
}

/* ── drafts ─────────────────────────────────────────────── */

/**
 * The drafts this package parses: every one `@moqtap/codec` speaks.
 *
 * One entry point per draft, carrying that draft's decoder and no other. The
 * root `@moqtap/codec` entry, which statically imports every draft at 39.6 KB
 * gz against 5.3 KB for one, must never be reachable from any collector module.
 *
 * The range starts at 07 because that is where `@moqtap/codec` starts. Drafts 04
 * through 06 have implementations in the field and no decoder in this workspace,
 * so they degrade to transport-only metrics like any other unrecognised
 * protocol.
 */
export type SupportedDraft =
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15
  | 16
  | 17
  | 18
  | 19
  | 20
  | 21
  | 22
  | 23

/**
 * Any decoded control message, from any draft.
 *
 * Declared exactly as `@moqtap/codec`'s `core/accessors.ts` declares it, so the
 * field-spelling accessors port across unchanged. The codec's control messages
 * spell their fields in **snake_case** (`request_id`, `track_alias`) while its
 * data-stream types use camelCase (`requestId`, `trackAlias`), so a reader that
 * assumes one spelling reads `undefined` from half the wire — which is why the
 * copied accessors must try both.
 *
 * **Widen decoded messages with {@link asAnyMessage}, never by assignment.**
 */
export type AnyMessage = Readonly<Record<string, unknown>>

/**
 * Widen a decoded codec message to {@link AnyMessage}.
 *
 * Necessary, not cosmetic. The codec's message types are `interface`s, and
 * TypeScript grants an implicit index signature only to *type aliases*, so
 * `Draft20Message` is **not** assignable to `Record<string, unknown>`:
 *
 * ```
 * error TS2322: Type 'Draft20Message' is not assignable to type
 *   'Readonly<Record<string, unknown>>'.
 *   Index signature for type 'string' is missing in type 'Draft20Setup'.
 * ```
 *
 * One helper here beats an `as unknown as` at every decode site in three
 * modules.
 */
export function asAnyMessage(msg: object): AnyMessage {
  return msg as AnyMessage
}

/**
 * The "more bytes needed" sentinel for every incremental reader.
 *
 * A unique symbol, so `x === NEED` is exact and no decoded value can ever
 * impersonate it. **Import it; never re-declare it.** A second
 * `Symbol('need')` in another module is a different value AND a different
 * type, so every `=== NEED` check across that boundary silently returns false
 * and every buffered prefix is treated as a decoded value.
 */
export const NEED: unique symbol = Symbol('need')
export type Need = typeof NEED

export interface VarintReader {
  /**
   * Returns {@link NEED} when the buffer holds a legal *prefix* of an encoding
   * and cannot yet complete it. Must never throw and must never return a
   * partial value: The whole point is that the two varint families disagree
   * on the same bytes and return plausible wrong numbers rather than failing.
   */
  read(b: Uint8Array, i: number): { value: bigint; next: number } | Need
}

export interface DecodedControl {
  /**
   * `null` when the frame did not decode — an unknown or extension codepoint,
   * or a malformed payload. Counted and skipped, never fatal: the codec's
   * `createStreamDecoder` calls `controller.error()` on `UNKNOWN_MESSAGE_TYPE`
   * and kills the control plane for the whole session, which is precisely the
   * behaviour this shape exists to avoid.
   */
  readonly value: AnyMessage | null
  /**
   * Bytes the frame occupied. On a decode failure the codec reports nothing, so
   * this is the length the manual framer already measured — control frames are
   * `varint type` + `uint16 BE length` + payload in every supported draft, which
   * is why the framer can always skip a frame it cannot decode.
   */
  readonly bytesRead: number
}

/** What a data stream's first byte suggests it is. See {@link DraftAdapter.sniff}. */
export type StreamKind = 'control' | 'subgroup' | 'fetch' | 'unknown'

/**
 * What a draft's auth mask did to one control frame.
 *
 * Structurally the codec's `AuthRedaction`, restated here rather than imported
 * so that `types.ts` — which the always-loaded entry pulls — names no draft of
 * `@moqtap/codec`. The adapters live in the lazy per-draft chunks and are the
 * only modules in this package that import the codec at all.
 */
export interface ControlRedaction {
  /** The frame, every Token Value overwritten, exactly as long as the input. */
  readonly bytes: Uint8Array
  /** How many Token Values were overwritten. */
  readonly redacted: number
  /**
   * A span could not be applied: our offsets and the frame disagree.
   *
   * A defect rather than a wire condition, and the frame's raw bytes must not
   * be shipped — the one thing that is certain is that a token was seen and
   * its position is not trusted.
   */
  readonly incomplete: boolean
  /**
   * Whether the message parsed all the way through.
   *
   * An unknown or extension codepoint is something a peer is allowed to send,
   * and those are shipped raw on purpose rather than losing the control
   * plane over one of them — but a message that cannot be parsed is a message
   * whose parameters cannot be walked, so `redacted === 0` there means nothing
   * was found, not that there is nothing there. Counted, so the gap is a
   * number rather than a sentence nobody wrote down.
   */
  readonly decoded: boolean
}

/**
 * The only surface the decoder sees of a loaded draft module.
 *
 * Everything a *counting* decoder needs and nothing that would drag an encoder
 * in: every reader returns byte counts and ids, and none returns, views or
 * retains a payload. "Parse an object header, update counters, discard",
 * expressed as a type rather than as a discipline.
 *
 * Every method must be total. A malformed stream is counted as a parse failure
 * ({@link ParseFailureReason}) and abandoned; nothing here throws into the page.
 */
export interface DraftAdapter {
  readonly draft: SupportedDraft
  /**
   * The ALPN / `WT-Available-Protocols` string this draft negotiates with.
   *
   * From draft-15 that is `moqt-NN` and it is the only draft identifier a
   * session carries: the version appears nowhere on the wire. **Before
   * draft-15 it is `moq-00` for all eight of them**, so it identifies the
   * family and not the draft, and the draft comes from the selected version in
   * SERVER_SETUP instead (`src/draft/setup-probe.ts`). Eight adapters therefore
   * carry the same string here, and {@link draft} is what tells them apart.
   *
   * Every adapter takes this from `PROTOCOL_STRINGS`. Only
   * `@moqtap/codec/draft20` exports a `PROTOCOL_STRING` of its own, so sourcing
   * it from the codec would be a rule with one instance.
   */
  readonly protocolString: string
  readonly varint: VarintReader
  /** Decode ONE complete, already-framed control message. Never throws. */
  decodeControl(frame: Uint8Array): DecodedControl
  /**
   * Overwrite every Authorization Token value in ONE complete control frame,
   * before anything else sees it. Never throws.
   *
   * **Required, deliberately.** An optional member would let a new draft's
   * adapter ship without a mask and be silently unmasked; required means the
   * compiler asks the question when the draft is added, which is the only
   * moment anyone is thinking about it.
   */
  redactAuthTokens(frame: Uint8Array): ControlRedaction
  /**
   * Whole datagram in hand. Returns `null` on a parse failure — count, do not
   * throw. The codec's `decodeDatagram` returns a `DecodeResult` whose payload
   * is a **view** onto the caller's buffer; the adapter must reduce it to
   * counts and let the view go.
   */
  decodeDatagram(bytes: Uint8Array): DatagramCounts | null
  /**
   * First-byte stream sniff. **Heuristic, not authoritative.** MoQT permits
   * non-minimal varint encodings, so a subgroup header type of `0x10` may
   * legally arrive as the two-byte `0x8010`, whose first byte sniffs as
   * nothing. `'unknown'` is an ordinary outcome, not an error.
   */
  sniff(firstByte: number): StreamKind
  /**
   * End offset of the control frame starting at `i`, or {@link NEED} when the
   * buffer does not hold all of it yet.
   *
   * Per draft because the length field differs: a varint in drafts 07-10 and
   * from 23, a 16-bit big-endian field in 11-22. A framer that assumes one
   * silently mis-frames every control message on the others, so the
   * question belongs to the adapter, where a new draft has to answer it.
   */
  controlFrameEnd(b: Uint8Array, i: number): number | Need
  /** Per-draft subgroup header walk. Returns byte counts only; payload is skipped. */
  readSubgroupHeader(b: Uint8Array, i: number): SubgroupHeaderInfo | Need
  readSubgroupObject(
    b: Uint8Array,
    i: number,
    st: SubgroupHeaderInfo,
    prev: ObjectCursor,
  ): ObjectHeaderInfo | Need
  readFetchHeader(b: Uint8Array, i: number): FetchHeaderInfo | Need
  readFetchObject(b: Uint8Array, i: number, prev: ObjectCursor): ObjectHeaderInfo | Need
}

export interface SubgroupHeaderInfo {
  readonly trackAlias: bigint
  readonly groupId: bigint
  /**
   * Bit 0 of the header Type Flags. Every object on the stream then carries a
   * Properties Length the walk must skip; without it the per-object walk
   * desynchronises on the first object.
   */
  readonly propertiesPresent: boolean
  /** The header's Type Flags, for the bits whose meaning depends on the draft. */
  readonly typeFlags: number
  /**
   * The Subgroup ID the header states: the field where it is on the wire, 0
   * where the type says zero. Not yet known under
   * {@link subgroupIsFirstObjectId}, where it is 0 here and the first object's
   * id on the stream.
   */
  readonly subgroupId: bigint
  /** The Subgroup ID is the first object's Object ID (drafts 11 on, by type). */
  readonly subgroupIsFirstObjectId: boolean
  /** Publisher Priority, 0-255, or -1 where the type leaves the byte off the wire. */
  readonly priority: number
  readonly headerBytes: number
  readonly next: number
}

export interface FetchHeaderInfo {
  /**
   * The Request ID of the message that opened the stream — **not necessarily a
   * FETCH**. In draft-20 a fill fetch stream carries the Request ID of the
   * SUBSCRIBE or REQUEST_UPDATE that requested the fill. That is why
   * `kind: 'fetch'` buckets are natively stable and need no epoch: the id is
   * the only thing on the stream, and ingest chains it back through the
   * control records, which carry the stream id.
   */
  readonly requestId: bigint
  readonly headerBytes: number
  readonly next: number
}

/**
 * Mutable walk state carried between objects on one data stream.
 *
 * Required, not an optimisation: both stream types delta-encode. A subgroup
 * object's id is `prevObjectId + 1 + delta` after the first, and a fetch
 * object's group and object ids resolve against the previous object's.
 *
 * The last three fields are a fetch stream's alone. A fetch object may leave
 * its Subgroup ID and Publisher Priority off the wire and mean the prior
 * object's, so the walk keeps them; an End-of-Range marker has neither and
 * leaves them as they were.
 */
export interface ObjectCursor {
  first: boolean
  prevObjectId: bigint
  prevGroupId: bigint
  /** The last object's Subgroup ID: what a later object's "prior" refers to. */
  prevSubgroupId: bigint
  /** The last stated Publisher Priority on the stream, or -1 before any. */
  prevPriority: number
  /** The last object had a Subgroup ID: false for a DATAGRAM-mode fetch object. */
  hadSubgroup: boolean
  /**
   * A fetch stream's groups descend: Group ID Deltas count down (drafts 18
   * on). `null` while the control plane has not said, when a delta cannot be
   * read and the walk sets {@link orderMissing} instead.
   */
  descending: boolean | null
  orderMissing: boolean
  /**
   * A fetch stream whose request was not observed: a Group ID Delta with no
   * group order sets {@link ungrouped} instead of {@link orderMissing}.
   */
  unseen: boolean
  /** The walk read a Group ID Delta it could not resolve; every later group is unknown. */
  ungrouped: boolean
}

/** A cursor before the first object of a stream. */
export function newCursor(): ObjectCursor {
  return {
    first: true,
    prevObjectId: 0n,
    prevGroupId: 0n,
    prevSubgroupId: 0n,
    prevPriority: -1,
    hadSubgroup: false,
    descending: false,
    orderMissing: false,
    unseen: false,
    ungrouped: false,
  }
}

export interface ObjectHeaderInfo {
  readonly objectId: bigint
  readonly groupId: bigint
  readonly payloadLength: number
  /**
   * Present only when `payloadLength === 0`, where a varint Object Status
   * occupies the position a payload would have. **This branch is the one
   * `createSubgroupStreamDecoder` omits**, and omitting it desynchronises every
   * byte after the first status object.
   */
  readonly status?: bigint
  readonly headerBytes: number
  /** Offset of the next object's first byte: payload skipped, never viewed. */
  readonly next: number
  /**
   * An indicator on a fetch stream, not an object: an End-of-Range marker (a
   * range of objects does not exist, is unknown, timed out or is gone), or,
   * from draft-23, End of Group or End of Track. Those two report the ended
   * group and Object ID 2^64-1, the prior Object ID they leave.
   */
  readonly marker?: true
  /** The marker's Serialization Flags: 0x8C, 0x10C, 0x20C, 0x40C, 0x80 or 0x81. */
  readonly markerFlags?: number
  /** Where the object's property block lies in the walked buffer, when it has one. */
  readonly propsStart?: number
  readonly propsEnd?: number
}

export interface DatagramCounts {
  readonly trackAlias: bigint
  readonly groupId: bigint
  readonly objectId: bigint
  readonly headerBytes: number
  readonly payloadBytes: number
  readonly status?: bigint
  /** Publisher Priority, or -1 where the datagram leaves it off. */
  readonly priority: number
  /** The datagram's END_OF_GROUP flag (drafts 12 on). */
  readonly endOfGroup?: boolean
  /** The datagram's property block, a view valid only while it is counted. */
  readonly props?: Uint8Array
}

/**
 * The header fields of the object a counter has just reported, read only while
 * its `onObject` runs. Kept off {@link ObjectSample} so a baseline object costs
 * nothing for them.
 */
export interface ObjectHeaderFields {
  /** Publisher Priority, or -1 where the object's header does not carry one. */
  readonly priority: number
  /** Subgroup ID, or `null` where the object has none: a datagram, or a DATAGRAM-mode fetch object. */
  readonly subgroupId: bigint | null
}

/* ── the bucket key: the track-state decision ─────────────────────── */

/**
 * `alias` — a subgroup stream or a datagram, keyed by Track Alias.
 * `fetch` — a fetch stream, keyed by the Request ID that opened it, because
 * `FetchStreamHeader` carries nothing else.
 */
export type BucketKind = 'alias' | 'fetch'

/**
 * The rollup bucket key, and the whole of the client's track state.
 *
 * `id` is the raw wire number the data-stream header already carries —
 * `trackAlias` for subgroup and datagram streams, `requestId` for fetch
 * streams. `dir` comes free from the seam and separates the two alias spaces of
 * a bidirectional session. `epoch` is bumped when the control plane rebinds a
 * *live* alias to a different request.
 *
 * The epoch exists because alias uniqueness is genuinely weak: draft-20 forbids
 * only *simultaneous* reuse ("The same Track Alias MUST NOT be used by a
 * publisher to refer to two different Tracks simultaneously in the same
 * session") and permits sequential rebinding once the prior subscription has
 * closed. Two tracks summed into one interval row under one raw alias are
 * unrecoverable at ingest, and the same mixing poisons the per-track median
 * that opens the capture windows — so the failure reaches the recording
 * minutes counted. Fifteen lines of epoch counter close it.
 *
 * The separate {@link RollupTrackWire.shared} flag covers the other case track
 * state has to answer: two concurrent subscriptions to the same track MAY share
 * one alias, and the publisher then sends each object once per subscription.
 * Disambiguating *that* needs each subscription's filter evaluated against
 * every object header on the device, which nothing proposed for this package
 * does. The flag tells ingest the resulting duplicates are structural rather
 * than a fault, at three lines instead of per-object filter evaluation.
 *
 * **NO NAME, NAMESPACE, STATUS, REASON PHRASE OR LIFECYCLE TIMESTAMP EVER
 * LEAVES THE DEVICE.** Ingest joins them from the control bytes the baseline
 * already ships, where a control-plane reparse is required to exist anyway.
 */
export interface BucketKey {
  readonly dir: Direction
  readonly kind: BucketKind
  readonly id: bigint
  readonly epoch: number
}

/** Stable string form: `${dir}:${kind}:${id}:${epoch}`. */
export type BucketKeyString = string

/**
 * The canonical string form of a {@link BucketKey}.
 *
 * The one place the key is stringified. Map keys, columnar `cols.key` entries
 * and `hdr` record keys must all agree byte for byte or ingest re-splits one
 * track into several, so nothing may build this string by hand.
 */
export function bucketKeyString(k: BucketKey): BucketKeyString {
  return `${k.dir}:${k.kind}:${k.id}:${k.epoch}`
}

/**
 * A {@link BucketKey} in the form records carry. `v` is the id as a decimal
 * string: `JSON.stringify` throws on a bigint, and a number loses precision
 * past 2^53.
 */
export function bucketKeyWire(k: BucketKey): RollupTrackWire['key'] {
  return { d: k.dir, k: k.kind, v: k.id.toString(), e: k.epoch }
}

/**
 * Abstract exchange kinds. Latencies key on these, never on wire message
 * names: draft-15 unifies `request_ok`/`request_error` where earlier drafts have
 * per-request-type responses, so a metric keyed on message names fragments
 * across drafts and cannot be compared.
 */
export type ExchangeKind =
  | 'subscribe'
  | 'fetch'
  | 'announce'
  | 'track-status'
  | 'publish'
  | 'setup'
  | 'other'

/**
 * One outstanding request, keyed by the bidirectional stream it was sent on.
 *
 * From draft-17 each request gets its own bidi stream and **responses
 * carry no request id** — draft-20's SUBSCRIBE_OK has `track_alias` and
 * parameters and no id at all. The
 * stream is the only thing tying a response to its request, so without this map
 * *no* latency is computable on any draft from 17 on.
 */
export interface PendingRequest {
  readonly requestId: bigint
  readonly kind: ExchangeKind
  readonly sentMono: Mono
  readonly dir: Direction
}

/**
 * What the decoder asks for a bucket key, and the only control-plane state the
 * client keeps. Implemented by `TrackKeys` in the decode module.
 *
 * `applyControl` must read **only** the fields {@link BucketKey} needs — track
 * alias, request id, message kind. Reading a name or a namespace out of a
 * decoded message here would put it one field access from the wire and defeat
 * the whole point of keying on the raw alias.
 */
export interface TrackKeyResolver {
  /** `null` when the bucket cap has been reached — counted, never silently merged. */
  aliasKey(dir: Direction, alias: bigint): BucketKey | null
  fetchKey(dir: Direction, requestId: bigint): BucketKey | null
  applyControl(msg: AnyMessage, dir: Direction, streamId: number, at: Mono): void
  pendingFor(streamId: number): PendingRequest | undefined
  /** The path a fetch stream answering `requestId` delivers on; `null` when the request was not observed. */
  fetchPath(dir: Direction, requestId: bigint): DeliveryPath | null
  /** Whether that stream's groups descend; `null` while nothing observed settles it. */
  descending(dir: Direction, requestId: bigint): boolean | null
  /** Feeds the `conn-close` and `end` counters. */
  readonly bucketsRefused: number
}

/**
 * Whether a bucket's track is still being delivered, as far as the control
 * plane shows.
 *
 *  - `open`: an observed subscription, publish or fetch stands behind it and
 *    has not ended.
 *  - `ended`: its request, its stream or its connection has ended, or its alias
 *    has been rebound.
 *  - `unbound`: objects arrived under an alias no observed request bound, so
 *    nothing seen can say whether it has ended.
 */
export type TrackLiveness = 'open' | 'ended' | 'unbound'

/* ── decoder → rollup ───────────────────────────────────────── */

/**
 * One counted object. **Never retained** — the rollup folds it into counters
 * and histograms and drops it. "the expensive thing is not observing
 * objects, it is recording one event per object."
 */
export interface ObjectSample {
  readonly key: BucketKey
  readonly groupId: bigint
  readonly objectId: bigint
  readonly headerBytes: number
  readonly payloadBytes: number
  /**
   * A non-Normal Object Status. Absent on every Normal object, a zero-length
   * one with an explicit 0x0 included: that is an arrival with no payload.
   */
  readonly status?: bigint
  /** The stream the object arrived on; absent on a datagram. */
  readonly streamId?: number
  readonly at: Mono
  /** How the object was delivered. */
  readonly path: DeliveryPath
  /** The object's Subgroup ID; `null` for a datagram or a datagram-flagged fetch object. */
  readonly sub: bigint | null
  /** The subgroup header's FIRST_OBJECT bit (drafts 18 on). */
  readonly fo: boolean
  /** The stream is a subgroup stream on a draft that has FIRST_OBJECT. */
  readonly foKnown: boolean
  /** The subgroup header's END_OF_GROUP bit, or the datagram's END_OF_GROUP flag. */
  readonly eog: boolean
}

/**
 * How an object reached the viewer. Nothing on the wire tells a cache from a
 * live path. `fetch_unseen` is a fetch stream whose request was not observed,
 * where nothing tells a FETCH from a fill or a joining FETCH.
 */
export type DeliveryPath =
  | 'sub_stream'
  | 'datagram'
  | 'fetch'
  | 'fetch_joining'
  | 'fill'
  | 'fetch_unseen'

/** What a path said about objects other than by delivering them, as on the wire. */
export interface MarkSample {
  readonly key: BucketKey
  /**
   * A non-Normal Object Status, a FETCH End-of-Range marker, a gap property,
   * or a FETCH End of Group or End of Track indicator (draft-23 on), whose
   * `groupId`/`objectId` are the Object it follows.
   *
   * An End-of-Range marker's `groupId`/`objectId` are the entry before it, or
   * its own end when it opens the stream (`first`). After End of Group or End
   * of Track that entry is {G, 2^64-1}.
   */
  readonly what:
    | { readonly status: bigint }
    | {
        readonly range: number
        readonly g2: bigint
        readonly o2: bigint
        /** The marker is its stream's first entry. */
        readonly first: boolean
      }
    | { readonly gap: 'group' | 'object'; readonly n: bigint }
    | { readonly end: 'group' | 'track' }
  readonly groupId: bigint
  readonly objectId: bigint
  readonly path: DeliveryPath
  readonly streamId?: number
  readonly at: Mono
}

export interface ControlFrameEvent {
  readonly dir: Direction
  readonly streamId: number
  readonly at: Mono
  /**
   * The exact frame, type byte through payload end. **Borrowed** — the sink
   * copies if it retains. Shipped raw at baseline whether or not it decoded,
   * so an unknown or extension codepoint is counted and skipped rather than
   * killing the control plane.
   */
  readonly bytes: Uint8Array
  /** `null` when the frame did not decode: unknown codepoint, or malformed payload. */
  readonly message: AnyMessage | null
}

export type ParseFailureReason =
  | 'unknown-message-type'
  | 'malformed-control'
  // The auth mask reported a span it could not apply, so the
  // frame's raw bytes were dropped rather than shipped. Its own bucket
  // because it is a defect in our offset arithmetic, not a malformed peer.
  | 'redaction-failed'
  | 'malformed-datagram'
  | 'subgroup-desync'
  | 'fetch-desync'
  // A fetch stream on draft 18 or later whose group order the observed
  // control plane never settled: its Group ID Deltas cannot be read.
  | 'fetch-order-unknown'
  | 'unknown-stream-type'
  | 'bucket-cap'

/**
 * What the counting decoder writes into. Implemented by `RollupEngine`.
 *
 * The decoder and the rollup meet here and nowhere else — the two modules share
 * this interface and no file.
 */
export interface CountingSink {
  onObject(s: ObjectSample): void
  /** A status object, a FETCH range marker or a gap property, as received. */
  onMark?(m: MarkSample): void
  /** More of an object's payload arrived on `streamId`, in a chunk delivered at `at`. */
  onPayload?(streamId: number, at: Mono): void
  onControlFrame(e: ControlFrameEvent): void
  /** `key` is `null` when the failure happened before a bucket could be resolved. */
  onParseFailure(key: BucketKey | null, reason: ParseFailureReason): void
  /** A data stream's header named its track: a subgroup or fetch stream. */
  onStreamHeader?(h: StreamHeaderSample): void
  /**
   * An object on a fetch stream whose request was not observed, past the
   * first group change from draft-18, where its group is not known.
   */
  onUngrouped?(): void
}

/** A data stream's header, before any object on it. */
export interface StreamHeaderSample {
  readonly key: BucketKey
  readonly streamId: number
  readonly path: DeliveryPath
  /** The subgroup header's Group ID; `null` on a fetch stream. */
  readonly groupId: bigint | null
  /** The subgroup header's END_OF_GROUP bit. */
  readonly eog: boolean
  readonly at: Mono
}

/* ── histograms ──────────────────────────────────────────────────────────── */

/**
 * The histograms this package emits.
 *
 * The encoding is fixed: log-spaced boundaries **identical for every emitter**,
 * so merging is elementwise addition and a fleet-wide p95 is exact to one
 * bucket width. Durations 17 buckets 1 ms → 65 s; sizes 20 buckets 1 B →
 * 512 KB; u16 counts, sparse-encoded.
 *
 * **No percentile is ever computed on the device**, because a device-side p95
 * cannot be merged with another device's afterwards.
 *
 * `groupOpenMs` is the only *data-plane* timing a consumer cannot reconstruct:
 * it is built from per-object arrival times, which reach ingest only inside
 * `hdr`, and `hdr` is elevated-only and droppable, so a baseline session ships
 * no evidence for it. Widening this union means widening `BOUNDARIES` with it.
 *
 * A per-subgroup count is absent because nothing carries the identity it needs
 * — the rollup reads no subgroup id.
 */
export type HistogramKind =
  | 'interArrivalMs'
  | 'deliveryMs'
  | 'objectSizeBytes'
  | 'groupCadenceMs'
  | 'groupOpenMs'
  | 'stallMs'
  | 'controlLatencyMs'
  | 'writerReadyMs'

/**
 * Sparse: parallel arrays of bucket index and count. Merged by elementwise add.
 *
 * `n` and `sum` are not optional and not decoration: every mean has to ship
 * its denominator, because a per-session mean averaged across
 * sessions without weighting makes short broken sessions dominate the fleet
 * number — exactly the sessions whose numbers mean least.
 */
export interface HistogramWire {
  readonly i: readonly number[]
  readonly c: readonly number[]
  /** Denominator ships with every mean. */
  readonly n: number
  readonly sum: number
}

/**
 * A customer-defined metric, recorded through `observe()`.
 *
 * `agg` is declared, never inferred. A pre-computed percentile is
 * refused by construction: there is no `percentile` aggregation, because one
 * device's p95 cannot be merged with another's.
 */
export interface MetricDefinition {
  readonly unit: string
  readonly agg: 'sum' | 'gauge' | 'histogram'
  readonly buckets?: readonly number[]
}

/* ── configuration ──────────────────────────────── */

/**
 * The detail dial. An **ordered lattice**, and the order is load-bearing:
 * The ceiling and {@link TRIGGER_CAPTURE_LEVEL} are both positions on this
 * list rather than flags, so "a trigger may raise detail but never past
 * `headers`" is a comparison instead of a special case.
 *
 * `baseline` is always on and always the same — control-plane bytes plus the
 * rollup, measured at 1.8 KB gzipped per ten-minute session. Everything above
 * it counts toward billable usage.
 */
export const DETAIL_LEVELS = ['baseline', 'headers', 'headers+sizes', 'headers+data'] as const
export type DetailLevel = (typeof DETAIL_LEVELS)[number]

/**
 * What fired a flight-recorder dump. `stall` is the `gap` trigger as its
 * records name it; `player` is a dump the application asked for with
 * `escalate(level, reason, { dump: true })`.
 */
export type TriggerKind = 'stall' | 'cadence' | 'player'

/**
 * Flight-recorder triggers. **Absent means OFF, and every trigger defaults
 * to absent**, so automated mode ships off and a fresh install can never
 * open a capture window nobody asked for.
 *
 * An object keyed by kind rather than a list of kinds, because a list cannot
 * carry each trigger's parameters.
 *
 * `cadence.multiple` is a multiple of *the track's own observed median*
 * interval, not an absolute millisecond figure: `{ multiple: 3 }` fires at
 * 6,000 ms on a 2 s GOP and 750 ms on a 250 ms one, from one key, without the
 * customer knowing their own GOP length. `minSamples` is the warm-up: until
 * the median is established the trigger must not fire at all. `minGapMs`,
 * when set, is a floor under `multiple × median`, so a track with a short
 * median does not fire on network jitter.
 *
 * `gap.afterMs` is a delivery gap: no object on a track for `afterMs`. It
 * applies to a track that is still subscribed or fetching on an open
 * connection, once it has the same warm-up (`cadence.minSamples`, or 20
 * without one) and normally delivers objects more often than `afterMs`.
 * Neither trigger fires on the silence of a track whose subscription the
 * collector did not see, since it cannot see that subscription end either.
 * `stall` is accepted as another name for `gap`; given both, `gap` is used.
 *
 * `player: {}` arms the ring for the dumps `escalate(level, reason, { dump:
 * true })` asks for. It fires nothing on its own.
 */
export interface TriggerConfig {
  readonly gap?: { readonly afterMs: number }
  /** @deprecated Another name for {@link gap}. A resolved config carries `gap` only. */
  readonly stall?: { readonly afterMs: number }
  readonly cadence?: {
    readonly multiple: number
    readonly minSamples: number
    readonly minGapMs?: number
  }
  readonly player?: { readonly [k: string]: never }
}

/** What the player reported about a stall it saw, carried on the dump it asked for. */
export interface PlayerStall {
  /** Seconds of media buffered ahead of the playhead. */
  readonly bufferAheadS?: number
  /** At most 64 characters; a longer one is cut. */
  readonly reason?: string
}

/** The third argument of `escalate()`. */
export interface EscalateOptions {
  /**
   * Also dump the flight recorder as trigger kind `player`: on the page, the
   * page's and every linked worker's; on a `WorkerProbe`, that worker's only.
   * Needs `flightRecorder.triggers.player`. A dump is subject to the same
   * 30 s cooldown as the other triggers.
   */
  readonly dump?: boolean
  /** Carried on the dump as {@link FlightRecord.stall}. */
  readonly stall?: PlayerStall
}

export interface FlightRecorderConfig {
  /**
   * Memory budget on the customer's device — `'32MB'` or a byte count.
   * **Bounded in bytes, never in seconds**: how many seconds a depth
   * buys depends on object rate and bitrate, and advertising a duration would
   * be advertising a number this package does not control.
   *
   * The ring carries payloads, so this is a memory budget and nothing else: it
   * is never persisted and never uploaded as-is.
   */
  readonly depth: string | number
  readonly triggers: TriggerConfig
  /**
   * The **post-event timeout**: how long a triggered capture window stays
   * elevated with nobody closing it.
   *
   * It is a backstop, not the primary mechanism. A window closes on the
   * application calling `resolve()`, on the ring filling, on the page
   * unloading, or on this timeout — and there is deliberately no fifth
   * condition, because "the fault recovered" is a player-level judgement this
   * package does not have. It sees objects arriving, not a rebuffer ending, so
   * a collector that inferred recovery would close early on a stall still
   * happening and hold open through one that had ended.
   *
   * Short on purpose: it bounds the cost of a developer who arms a trigger and
   * never resolves it, and the pre-trigger ring already holds the part of the
   * story a longer window could not recover anyway.
   */
  readonly windowMs: number
}

/**
 * What the session is *about* — descriptive, optional, and shipped once in the
 * setup record rather than on every record.
 *
 * Grouped because they behave identically and are decided together: none of
 * them changes what the collector does, and all of them change how a session is
 * found later.
 */
export interface SessionContext {
  /**
   * **Treated as personal data**: the field with real privacy weight, and the
   * one no default can be right for. Sent as given, unless
   * {@link PrivacyConfig.hashActorId} is on.
   */
  readonly actorId?: string
  readonly contentId?: string
  readonly environment?: string
  readonly release?: string
  /**
   * Your own labels for the session, found by exact key and value later. At
   * most 16; a key is 1 to 32 characters and a value 1 to 128. A tag outside
   * those bounds is reported as MQ1114 and left out.
   */
  readonly tags?: Readonly<Record<string, string>>
}

/** What `setContext()` changes. Tags are added to the session's, a key named again replacing its value. */
export interface ContextUpdate {
  readonly actorId?: string
  readonly contentId?: string
  readonly tags?: Readonly<Record<string, string>>
}

/** The rollup: how often it closes, and how many tracks it will follow. */
export interface MetricsConfig {
  readonly intervalMs: number
  /**
   * Distinct tracks followed before the overrun policy fires. **Detect,
   * never silently truncate**: reaching this counts and alarms
   * rather than quietly dropping the next track.
   */
  readonly maxTracks: number
}

/** Spend, and only spend. */
export interface BudgetConfig {
  /**
   * The spend ceiling, denominated in elevated minutes because that is the
   * metering axis. Reaching it drops to baseline and refuses further
   * elevation for the session.
   */
  readonly elevatedMinutes: number
}

/** Everything about getting bytes off the device. */
export interface UploadConfig {
  readonly intervalMs: number
  readonly byteThreshold: number
  /** The front-loaded schedule, as offsets from `ready`. Default `[45000]`. */
  readonly earlyFlushesMs: readonly number[]
  readonly maxAttempts: number
  /**
   * How long one upload request may go unanswered before it is abandoned and
   * treated as a transient failure.
   *
   * A blackholed or tarpitted endpoint accepts the socket and answers nobody,
   * and `fetch` has no timeout of its own, so without this a single request is
   * pending for the life of the page. It bounds one *request*, not the drain:
   * `drainDeadlineMs` is what bounds `flush()` and `end()`.
   */
  readonly timeoutMs: number
  /**
   * How long `flush()` and `end()` may spend draining the outbox before they
   * give up and resolve anyway. `end()` first collects each linked worker's
   * last records, within half of it.
   *
   * `timeoutMs` alone is not enough — `maxAttempts` requests plus backoff is far
   * past any deadline a page tearing down can wait for — so the drain carries
   * its own overall deadline. Expiry is not data loss: the chunk stays queued
   * and persisted, and is retried until ingest answers.
   */
  readonly drainDeadlineMs: number
  /** The cap on a `sendBeacon` payload. */
  readonly beaconMaxBytes: number
  /**
   * How uploads time objects: `object`, each object's arrival (the default),
   * or `group`, one time per run of objects, which uploads less. Ingest may
   * ask for `group`; it never raises `group` to `object`.
   */
  readonly timing: Timing
}

/** How an upload times objects: per object, or per run of objects. */
export type Timing = 'object' | 'group'

/** The IndexedDB backlog, sized by what is waiting to upload. */
export interface StorageConfig {
  readonly quotaBytes: number
}

/**
 * The `init()` argument, and the only place configuration lives — not a
 * global, not a `data-` attribute, not build-time substitution. It is the only
 * form that gives a TypeScript user completion, supports per-session values not
 * known at build time, and puts the whole configuration at one call site where
 * a reviewer can see it.
 */
export interface CollectorConfig {
  readonly apiKey: string
  /**
   * Where uploads go. Absent means the hosted ingest
   * ({@link DEFAULT_ENDPOINT}); set it to send to your own collector or a
   * first-party proxy. Whichever origin is in force is the one `connect-src`
   * entry the page needs.
   *
   * Supplied-but-empty is fatal rather than defaulted: that is a typo in an
   * override, and defaulting past it would send traffic somewhere unchosen.
   */
  readonly endpoint?: string
  readonly detail?: DetailLevel
  readonly context?: SessionContext
  readonly metrics?: Partial<MetricsConfig>
  readonly flightRecorder?: Partial<FlightRecorderConfig>
  readonly budget?: Partial<BudgetConfig>
  readonly upload?: Partial<UploadConfig>
  readonly storage?: Partial<StorageConfig>
  readonly limits?: Partial<Limits>
  readonly privacy?: Partial<PrivacyConfig>
  readonly onInternalError?: (err: unknown) => void
  /**
   * A clock of your own that is synchronised to UTC, read at every upload.
   * Insight uses it only to compare two times that both have one.
   */
  readonly clock?: () => AppClockReading | null | undefined
}

/** What {@link CollectorConfig.clock} returns: now, and how far off it may be. */
export interface AppClockReading {
  /** UTC milliseconds since 1970, fractional. */
  readonly nowMs: number
  /** The bound on its error, in milliseconds. */
  readonly errorMs: number
}

/**
 * **Safety valves a healthy integration never touches.**
 *
 * Deliberately narrow. A bag of unrelated numbers — transport caps beside
 * decoder caps beside buffer sizes beside flush cadence beside upload retry
 * policy beside a teardown deadline — leaves a reader unable to tell which knob
 * belongs to which decision, so anything a customer might deliberately set
 * lives in {@link MetricsConfig}, {@link UploadConfig} or
 * {@link BudgetConfig}; what is left fires only on something going wrong.
 *
 * The no-silent-constants rule still governs every one of them: a named key, a
 * recorded default, and a one-line provenance string. That rule is why the
 * hard-coded numbers live here rather than in the code that uses them — the
 * 8-transport cap, the 5,000/s — and why the dormant ring, which nothing sizes
 * at all, has a key.
 */
export interface Limits {
  readonly maxConcurrentTransports: number
  readonly controlRatePerSec: number
  readonly dormantRingBytes: number
  /** Header bytes buffered before a stream is declared desynchronised, never more. */
  readonly maxHeaderSlackBytes: number
  /** How long a linked worker has to answer before its link is recorded as `timeout`. */
  readonly linkTimeoutMs: number
}

/** What never leaves the device. */
export interface PrivacyConfig {
  /**
   * Overwrite Authorization Token values before they reach anything that keeps
   * them. **Defaults to on.**
   *
   * The opposite default is one where the safe outcome requires having thought
   * about it, and the people most likely not to have thought about it are
   * exactly the ones running a trial. Turning it off is a deliberate act by
   * somebody who has decided their tokens may be shipped to our ingest.
   */
  readonly maskAuthParams: boolean
  /**
   * Send `actorId` as the first 32 hex digits of
   * `sha256(apiKey + ':' + actorId)`, so the raw id never leaves the device.
   * The same id under the same key always hashes the same, so a user's sessions
   * still group, and `ids()` reports the hash to look them up by. Off by
   * default.
   */
  readonly hashActorId: boolean
}

/**
 * A {@link CollectorConfig} with every default applied.
 *
 * Spelled out rather than derived from `Required<Omit<…>>`, which reaches only
 * the top level and leaves every nested bag's own fields optional. Each field
 * here is required all the way down, so a bag `resolveConfig` forgets to fill
 * is a compile error rather than an `undefined` a consumer papers over.
 *
 * `context` is required-but-empty rather than absent: an unset `actorId` is
 * `''`, so the setup record has one shape and not two.
 */
export interface ResolvedConfig {
  readonly apiKey: string
  readonly endpoint: string
  readonly sessionId: string
  readonly detail: DetailLevel
  readonly context: Required<SessionContext>
  readonly metrics: MetricsConfig
  readonly flightRecorder: FlightRecorderConfig
  readonly budget: BudgetConfig
  readonly upload: UploadConfig
  readonly storage: StorageConfig
  readonly limits: Limits
  readonly privacy: PrivacyConfig
}

/* ── envelope records ─────────────────────────────────────────────── */

/**
 * Bit 31 of a frame's u32 length prefix. **Set = raw bytes, clear = JSON.**
 *
 * The envelope is `[u32 len][payload]` with JSON and raw frames interleaved and
 * no way to tell them apart; this is that missing tag. Frame lengths are `< 2^31`
 * by construction — a batch seals at ~32 KB and a beacon caps near 64 KB
 * — so bit 31 is free.
 *
 * **Read it with `>>> 0`, never with a `===` on `&`.** JavaScript's bitwise
 * operators coerce to int32, so `(0x80000004 & FRAME_RAW_FLAG)` is
 * `-2147483648`: truthy, but never `=== FRAME_RAW_FLAG`. Use
 * `(prefix & FRAME_RAW_FLAG) !== 0` for the flag and
 * `(prefix & FRAME_LENGTH_MASK) >>> 0` for the length.
 */
export const FRAME_RAW_FLAG = 0x8000_0000

/** The length half of a frame prefix, once {@link FRAME_RAW_FLAG} is masked off. */
export const FRAME_LENGTH_MASK = 0x7fff_ffff

export type RecordType =
  | 'batch'
  | 'setup'
  | 'conn-open'
  | 'conn-close'
  | 'rollup'
  | 'ctrl'
  | 'hdr'
  | 'flight'
  | 'note'
  | 'life'
  | 'link'
  | 'end'
  | 'escalation'
  | 'ident'

export interface RecordBase {
  readonly t: RecordType
  /** Monotonic ms from the session anchor ({@link ClockAnchor.originMono}). */
  readonly ts: Mono
  /**
   * Which detail level produced this record. Ingest attributes billable bytes
   * by it, so it is on every record and never inferred from context.
   */
  readonly lvl: DetailLevel
  /** The record's number in the emitter: its last field, set as it is buffered in the page. */
  readonly rseq?: number
}

/**
 * **ALWAYS the first frame after a body's preamble**, on both the `fetch()`
 * and `sendBeacon` paths: the body's key, its clock and what it references.
 *
 * `seq` numbers the emitter's bodies from zero with no gaps, across the page's
 * sessions: it is taken at seal time, so a number is never held, reserved or
 * skipped. `idempotencyKey` is `sha256(sessionId + ':' + instanceId + ':' + seq)`.
 */
export interface BatchRecord {
  readonly t: 'batch'
  readonly v: 2
  readonly sessionId: string
  readonly instanceId: string
  readonly seq: number
  readonly idempotencyKey: string
  /** This instance's last body. Its `seq` is the `finalSeq` on the `end` record it carries. */
  readonly final: boolean
  readonly lvl: DetailLevel
  /**
   * The body's clock: `base_us` mono µs at its base, the clock `epoch`, its
   * resolution, and the epoch's latest exchange sample when it has one.
   */
  readonly clk: {
    readonly base_us: number
    readonly epoch: number
    readonly res_us: number
    readonly o_us?: number
    readonly r_us?: number
    readonly at_us?: number
    readonly pop?: string
    /** `CollectorConfig.clock`'s offset to UTC, its bound, and the mono µs it was read at. */
    readonly app?: { readonly o_us: number; readonly e_us: number; readonly at_us: number }
  }
  /** The emitter's last rseq, what it dropped before encoding, and each connection's totals. */
  readonly tail: {
    readonly last_rseq?: number
    readonly pre_drop: { readonly records: number; readonly objects: number }
    readonly conn: readonly (readonly [c: number, objects: number, bytes: number])[]
  }
  /** Each connection the body references; `draft` once the monitor has seen it. */
  readonly conn: readonly { readonly c: number; readonly draft?: number; readonly relay: string }[]
  readonly trk: readonly { readonly id: number; readonly key: RollupTrackWire['key'] }[]
  /** Present at `group` timing: the body's runs carry no per-object times. */
  readonly timing?: 'group'
  /**
   * Where the browsing-session id came from: `stored` (read from the tab's
   * `sessionStorage`), `new` (minted and written there) or `page` (storage
   * unavailable: the id covers this page load only).
   */
  readonly ss?: SessionIdSource
}

/** Where a browsing-session id came from. */
export type SessionIdSource = 'stored' | 'new' | 'page'

/** Sent once per instance, in its first body. */
export interface SetupRecord extends RecordBase {
  readonly t: 'setup'
  /** The page's clocks at `init()`. Every `ts` in the instance, workers' included, is relative to it. */
  readonly anchor: ClockAnchor
  readonly identity: Pick<Identity, 'sessionId' | 'instanceId'>
  /** Every session id is minted by the monitor. */
  readonly idSource: 'minted'
  readonly collectorVersion: string
}

/**
 * The session's identity. The first of a session carries every field it has;
 * a later one what `setContext()` set, from this record on. Tags add to the
 * session's; an empty string clears a field.
 */
export interface IdentRecord {
  readonly t: 'ident'
  readonly v: 1
  /** Device mono µs, on the runs' clock. */
  readonly at_us: number
  readonly actor?: string
  readonly content?: string
  readonly env?: string
  readonly release?: string
  readonly tags?: Readonly<Record<string, string>>
  readonly rseq?: number
}

/** Where a connection's transport lives. */
export type Realm = 'page' | 'worker'

/** One role a connection plays. A connection is routinely both. */
export type Role = 'publisher' | 'subscriber'

/**
 * A connection opened: one `WebTransport`, in the page or in a linked worker.
 *
 * Sent at open, and again when the transport is ready or the draft, the
 * protocol, the offered drafts or a new role becomes known. Ingest merges the copies, and each one carries everything known so far.
 */
export interface ConnOpenRecord {
  readonly t: 'conn-open'
  readonly v: 2
  /** The connection's ordinal within the page load: never reused, the runs' and marks' `c`. */
  readonly c: number
  /** The id `connectionIdOf()` returns. */
  readonly conn: string
  /** The `new WebTransport()` call, device mono µs on the runs' clock. */
  readonly at_us: number
  readonly realm: Realm
  /** When `ready` resolved, on the same clock. Absent on a connection that never became ready. */
  readonly ready_us?: number
  readonly draft?: SupportedDraft
  readonly protocol?: string
  /**
   * The draft numbers the page offered: from the `WebTransport` constructor's
   * `protocols`, else from the version list of the CLIENT_SETUP it sent.
   */
  readonly offered?: readonly number[]
  /** What the page passed the `WebTransport` constructor, when it passed any of these. */
  readonly options?: ConnOptions
  /** A set: `publisher` once the page sent an object on it, `subscriber` once it received one. */
  readonly roles?: readonly Role[]
  readonly content?: string
  /** The loud failure. Set means: transport-only metrics, raw control bytes still shipped. */
  readonly degraded?: 'draft-mismatch' | 'unsupported-protocol'
  readonly rseq?: number
}

/**
 * The `WebTransport` constructor options a connection reports. The offered
 * protocols are reported as drafts in `offered` instead, and the certificate
 * hashes are counted, never carried.
 */
export type ConnOptions = Omit<WebTransportOptionsInfo, 'protocols'>

/**
 * Why a connection ended, known for certain: `closed` (its `closed` resolved),
 * `failed` (`ready` or `closed` rejected), `page-end` (a `pagehide` that is
 * not persisted), `worker-gone` (the page terminated the worker hosting it, or
 * the worker called `self.close()`).
 */
export type ConnCloseCause = 'closed' | 'failed' | 'page-end' | 'worker-gone'

/** A connection ended. Written once, and only when its end is known. */
export interface ConnCloseRecord {
  readonly t: 'conn-close'
  readonly v: 2
  readonly c: number
  readonly conn: string
  /** Device mono µs on the runs' clock. */
  readonly at_us: number
  readonly cause: ConnCloseCause
  /** Who ended the transport, on a `closed` or `failed` cause. */
  readonly by?: CloseBy
  /** The close code and reason the transport ended with, when it closed rather than failed. */
  readonly code?: number
  readonly reason?: string
  readonly counters: { readonly parseFailures: number; readonly bucketsRefused: number }
  readonly rseq?: number
}

/**
 * One track's interval row.
 *
 * `key.v` is the {@link BucketKey} id as a **decimal string**, not a number:
 * the id is a `bigint` (aliases and request ids are vi64) and `JSON.stringify`
 * throws on a bigint. A `number` would silently lose precision past 2^53.
 *
 * Field names are short but descriptive on purpose: JSON field names are
 * the most compressible bytes on the wire, so shortening them past
 * readability trades debuggability for almost nothing.
 */
export interface RollupTrackWire {
  readonly key: {
    readonly d: Direction
    readonly k: BucketKind
    readonly v: string
    readonly e: number
  }
  /**
   * Two concurrent subscriptions share this alias, so `duplicates` here are
   * **structural** — draft-20 requires the publisher to send the object once
   * per matching subscription even when they share an alias — rather than a
   * fault. Ingest must not alert on them.
   */
  readonly shared?: boolean
  /** Bounds the interval for ingest and lets it detect ambiguity. 16 bytes per bucket. */
  readonly firstSeen: Mono
  readonly lastSeen: Mono
  /**
   * Objects, payload bytes, groups, duplicates and status objects: a send
   * track's only. A receive track's are in its runs and marks.
   */
  readonly objects?: number
  readonly payloadBytes?: number
  readonly headerBytes: number
  readonly groups?: number
  readonly duplicates?: number
  readonly statusObjects?: number
  readonly parseFailures: number
  /**
   * `pub.blockedMs`: total time this interval the page spent awaiting
   * `writer.ready` on a stream carrying this track. **Send side only**, and
   * omitted rather than sent as `0`, because a receive track can never have it
   * and a row per rx track saying so is bytes for nothing.
   *
   * A local scheduling fact: no byte on the wire records that a sender waited,
   * so this exists only if taken at the seam. Attribution is best-effort —
   * pressure sampled before the stream's subgroup header has been written has
   * no track to belong to yet, and lands in the session-level `writerReadyMs`
   * histogram alone. That histogram remains the total; this is the split.
   */
  readonly blockedMs?: number
  /**
   * `pub.ackedBytes`: bytes the transport confirmed delivered on streams
   * carrying this track, summed over the interval as **deltas** of the QUIC
   * stat, which is itself cumulative per stream.
   *
   * Chromium-only (`WebTransportSendStream.getStats()`), so its absence is
   * ordinary and never a fault. Send side only, and omitted when zero for the
   * same reason as {@link blockedMs}.
   */
  readonly ackedBytes?: number
  /**
   * Streams carrying this track that were reset this interval, by RESET_STREAM
   * error code as a decimal string: by the peer on a receive track, by the page
   * on a send track. At most 32 codes; the rest are counted under `other`.
   */
  readonly resets?: Readonly<Record<string, number>>
  /**
   * The request this bucket's objects are delivered for: the side that sent
   * it and its id, as a decimal string. Absent when no observed request binds
   * the bucket, or when two live requests share its alias.
   */
  readonly rq?: RequestLinkWire
  readonly hist: Partial<Record<HistogramKind, HistogramWire>>
}

/** See {@link RollupTrackWire.rq}. */
export interface RequestLinkWire {
  readonly d: Direction
  readonly v: string
}

/**
 * The interval rollup, computed at **every** detail level including
 * baseline — `detail` and `metrics.interval` are decoupled, which is what makes
 * the 1.8 KB baseline still report per-track object rate, bitrate, cadence,
 * gaps, duplicates, stalls and control latencies.
 */
export interface RollupRecord extends RecordBase {
  readonly t: 'rollup'
  readonly v: 1
  /**
   * The connection the tracks and counters belong to: track aliases are scoped
   * to one connection, so every rollup is too. `''` on the rollup that carries
   * only the page's custom metrics, which belong to no connection.
   */
  readonly conn: string
  /** The connection's ordinal within the emitter: never reused, the runs' and marks' `c`. */
  readonly c?: number
  readonly seq: number
  readonly startMono: Mono
  readonly endMono: Mono
  readonly tracks: readonly RollupTrackWire[]
  /** Session-wide counters, name → value. Flat by design: it merges by addition. */
  readonly session: Readonly<Record<string, number>>
  /** Monotonic/wall divergence — the device slept. An explanation, not an error. */
  readonly suspended?: boolean
  readonly custom?: readonly CustomMetricWire[]
}

/**
 * A customer metric, folded to fixed cost per interval regardless of how many
 * times `observe()` was called.
 */
export interface CustomMetricWire {
  readonly name: string
  readonly unit: string
  readonly agg: MetricDefinition['agg']
  readonly labels?: Readonly<Record<string, string>>
  readonly value?: number
  readonly hist?: HistogramWire
}

/**
 * A control frame, **immediately followed by exactly one raw frame** carrying
 * its bytes. Baseline: the control plane is shipped raw so ingest
 * can reparse it server-side, which is what lets every name and namespace stay
 * off the device.
 */
export interface CtrlRecord extends RecordBase {
  readonly t: 'ctrl'
  readonly conn: string
  /** The connection's ordinal within the emitter: never reused, the runs' and marks' `c`. */
  readonly c?: number
  /** The frame's capture time on the emitter's monotonic clock, µs: the runs' clock. */
  readonly at_us?: number
  readonly dir: Direction
  readonly streamId: number
  /** The control stream, numbered as the runs' `sid`. */
  readonly sid?: number
  /** Byte length of the raw frame that follows. */
  readonly n: number
  readonly kind?: ExchangeKind
  /** `false` when the frame was counted and skipped: unknown codepoint or malformed. */
  readonly decoded: boolean
}

/**
 * One object's header fields, written for every object counted while the
 * level is above `baseline`, and never at baseline. **No raw frame follows.**
 *
 * Decoded fields rather than the header's wire bytes: on a subgroup stream an
 * object's bytes hold a delta from the object before it and its Payload
 * Length, so they read only in an unbroken run (and `hdr` is droppable), and
 * they would put the payload size into a `headers` record. `ts` is the
 * object's arrival.
 *
 * `size` appears from `headers+sizes`. `headers+data` writes the same record
 * as `headers+sizes`: payload bytes never leave the device.
 */
export interface HdrRecord extends RecordBase {
  readonly t: 'hdr'
  readonly conn: string
  /** The connection's ordinal within the emitter: never reused, the runs' and marks' `c`. */
  readonly c?: number
  readonly key: RollupTrackWire['key']
  /** The stream the object arrived on, as `ctrl.streamId` numbers them; absent on a datagram. */
  readonly streamId?: number
  /** Group ID, as a decimal string: the id is a 62-bit varint. */
  readonly group: string
  /** Object ID, as a decimal string. */
  readonly object: string
  /** Object Status, on a status object only. */
  readonly status?: number
  /** Payload bytes. From `headers+sizes`. */
  readonly size?: number
  /**
   * Publisher Priority, where the object's header carries it. On a fetch
   * object that leaves it off, the priority last stated on its stream.
   */
  readonly priority?: number
  /**
   * Subgroup ID, as a decimal string, where the object has one: never on a
   * datagram or a DATAGRAM-mode fetch object.
   */
  readonly subgroup?: string
}

/**
 * One flight-recorder dump: the ring re-parsed at full resolution over
 * the trigger's window.
 *
 * **Columnar — parallel arrays, never one row per object.** One row per object
 * is the shape the O(1)-per-object budget exists to avoid, and it is avoided
 * here too: the dump is one record per body-sized slice, however many objects
 * each slice holds.
 *
 * Derived records cross the wire; the ring's payload bytes never do.
 */
export interface FlightRecord extends RecordBase {
  readonly t: 'flight'
  /** The connection whose track fired the trigger. */
  readonly conn: string
  /** The connection's ordinal within the emitter: never reused, the runs' and marks' `c`. */
  readonly c?: number
  readonly trigger: TriggerKind
  /** On a `player` dump: what the player reported. */
  readonly stall?: PlayerStall
  readonly windowStart: Mono
  readonly windowEnd: Mono
  /** All six arrays have the same length. `key` entries are {@link bucketKeyString} output. */
  readonly cols: {
    readonly key: readonly string[]
    readonly at: readonly number[]
    /** Decimal: ids are u64. */
    readonly group: readonly string[]
    readonly object: readonly string[]
    readonly bytes: readonly number[]
    readonly deliveryMs: readonly number[]
  }
  /**
   * The dump does not hold every object its trigger asked for: the ring had
   * already overwritten the window's head, a stream in it did not parse, or
   * the oldest objects were left out to keep the dump within its object cap
   * or its byte budget. In the last case `windowStart` is the first object
   * kept.
   */
  readonly truncated: boolean
  /**
   * Which slice of the dump this is, from 0, when the dump was too large for
   * one body. Every slice repeats the dump's `conn`, `ts` and `trigger`, and
   * its window is its own part of the dump's: each starts where the one before
   * it ended. Absent on a dump that is one record.
   */
  readonly part?: number
  /** How many slices the dump went out in. Present with {@link part}. */
  readonly parts?: number
  /**
   * Which of its recorder's dumps this slice belongs to, so a reader can put
   * one dump's slices together without its `ts`. Present with {@link part}.
   */
  readonly dump?: number
  /**
   * Where the whole dump's window ends: the trigger, on the same clock as
   * every slice's columns. Every slice carries it, so a dump whose last slice
   * never arrived is still placed exactly. Present with {@link part}.
   */
  readonly dumpEnd?: Mono
}

/** A customer annotation (`annotate()`). */
export interface NoteRecord extends RecordBase {
  readonly t: 'note'
  readonly name: string
  /** The connection the annotation is about, when the caller named one. */
  readonly conn?: string
  /** The `annotate()` payload, verbatim. Never inspected, never reshaped. */
  readonly data: unknown
}

/** The page's visibility, on the session timeline. */
export interface LifeRecord extends RecordBase {
  readonly t: 'life'
  readonly ev: 'hidden' | 'visible' | 'frozen' | 'resumed'
  /** On `resumed`: how long the page was in the back/forward cache. */
  readonly gapMs?: number
}

/**
 * What became of one `linkWorker()` call. Each link is reported on its own, so
 * one silent worker among several is named rather than averaged away.
 */
export interface LinkRecord extends RecordBase {
  readonly t: 'link'
  /** The page's id for this link. */
  readonly link: string
  /**
   * `linked` when the worker answered, `timeout` when it did not answer within
   * `limits.linkTimeoutMs`, `silent` when no message came from it for 10 s,
   * `gone` when the page terminated it.
   */
  readonly ev: 'linked' | 'timeout' | 'silent' | 'gone'
}

/**
 * The counters an instance ends with, because a collector that silently drops
 * is worse than one that says so.
 */
export interface EndCounters {
  readonly ringEvicted: number
  readonly ringEvictedBytes: number
  readonly chunksDropped: number
  readonly bucketsRefused: number
  readonly parseFailures: number
  /** Record types that were sampled rather than kept whole. */
  readonly sampledTypes: readonly string[]
  readonly overrunAt?: Mono
  readonly overrunSignal?: string
}

/**
 * This instance is done. It ends this instance only: the browsing session may
 * have other instances, after a reload or in a duplicated tab.
 *
 * `unload` is the page closing, `app` is `end()`, and `overrun` is the
 * collector stopping itself because the control plane outran it.
 */
export interface EndRecord extends RecordBase {
  readonly t: 'end'
  readonly reason: 'unload' | 'app' | 'overrun'
  /** The `seq` of this instance's last body, the one this record rides in. */
  readonly finalSeq: number
  readonly counters: EndCounters
}

/**
 * What raised or lowered detail, when, and by which trigger.
 *
 * `by` records the source because elevated duration counts toward recording
 * minutes, so what opened the window is part of the record.
 */
export type WindowClose = 'resolve' | 'timeout' | 'ring' | 'unload'

export interface EscalationRecord extends RecordBase {
  readonly t: 'escalation'
  readonly from: DetailLevel
  readonly to: DetailLevel
  readonly by:
    | { readonly kind: 'manual'; readonly reason?: string }
    | {
        readonly kind: 'trigger'
        readonly trigger: TriggerKind
        readonly key?: RollupTrackWire['key']
      }
    | { readonly kind: 'ceiling' }
    | {
        /**
         * Ingest held detail at `baseline`, or the hold ended and the session
         * returned to its configured level; `to` says which.
         */
        readonly kind: 'hold'
      }
    | {
        /** Ingest asked for it: someone opened a capture window covering this session. */
        readonly kind: 'remote'
        readonly reason?: string
      }
    | {
        /**
         * The window ended on one of the four conditions that close one.
         *
         * Separate from `manual` because three of the four are not a person:
         * the ring turning over is the collector, the post-event timeout is the
         * config, and unload is the browser. A dashboard attributing spend has
         * to be able to tell "a developer ended this" from "this ended itself",
         * and one `manual` bucket cannot say which.
         */
        readonly kind: 'window'
        readonly closed: WindowClose
        /** Free text from `resolve(reason)`; absent unless the caller passed one. */
        readonly reason?: string
      }
  readonly elevatedMinutesUsed: number
  readonly ceilingMinutes: number
}

export type EnvelopeRecord =
  | BatchRecord
  | SetupRecord
  | ConnOpenRecord
  | ConnCloseRecord
  | RollupRecord
  | CtrlRecord
  | HdrRecord
  | FlightRecord
  | NoteRecord
  | LifeRecord
  | LinkRecord
  | EndRecord
  | EscalationRecord
  | IdentRecord

/* ── sinks ────────────────────────────────────────────── */

/**
 * Where records go. Implemented by the flush queue; the rollup, the decoder and
 * the flight recorder write into it and know nothing else about the wire.
 */
export interface RecordSink {
  json(r: EnvelopeRecord): void
  /**
   * A raw frame. **MUST be preceded by its describing JSON record in the same
   * body** — a raw frame is unreadable without the `ctrl` record that
   * names it, and each POST is a complete self-contained frame stream,
   * so the pair may never straddle a body.
   */
  raw(bytes: Uint8Array): void
}

/**
 * Why the flush schedule asked for a seal. Sealing (the schedule) and releasing
 * (the pacer) are separate: the pacer may only slow *release*, never seal less
 * often, which is the only reading under which the "a crash loses at most 60
 * seconds" stays true.
 */
export type SealReason = 'ready' | 'early' | 'interval' | 'bytes'

/**
 * The release pacer's input. Object arrival rate is the only pressure
 * signal the spec names; `writerReadyMs` is this package's fallback for
 * publish-only sessions, which have no arriving objects.
 */
export interface PressureSample {
  readonly objectsPerSec: number
  readonly writerReadyMs?: number
  readonly at: Mono
}

export interface UploadOutcome {
  readonly ok: boolean
  readonly status?: number
  /** Terminal: a 4xx is counted and the chunk dropped, never retried forever. */
  readonly terminal: boolean
  /** The server's wall clock, for the four-timestamp handshake. */
  readonly serverWallMs?: number
  /** What ingest asked of the collector in its answer, if anything. */
  readonly directive?: Directive
}

/**
 * What an ingest response may ask, in its `x-moqtap-directive` header. Times
 * are the server's wall clock, in epoch milliseconds.
 *
 *  - `flushMs`: seal and upload this often until `until`, while someone is
 *    watching the session or the project's totals update more often than
 *    `upload.intervalMs`.
 *    1 to 60 s, never longer than `upload.intervalMs`, for at most 10 minutes.
 *  - `elevate`: raise detail to `level` until `until`, as `escalate()` would,
 *    for a capture window someone opened. At most `headers+sizes`, for at most
 *    30 minutes, and within `budget.elevatedMinutes`.
 *  - `hold`: keep detail at `baseline` until `until`, for at most 10 minutes
 *    from the response. Ingest sends it on every upload while the workspace's
 *    recording minutes for the month are used up. Every raise is refused while
 *    it lasts, and a raised level drops to `baseline` at the next rollup interval
 *    (`metrics.intervalMs`).
 *  - `timing`: `object` or `group`, stated on the clock exchange and on
 *    accepted uploads; a `group` here overrides an `upload.timing` of `object`.
 */
export interface Directive {
  readonly flushMs?: number
  readonly until?: number
  readonly elevate?: {
    readonly level: DetailLevel
    readonly until: number
    readonly reason: string
  }
  readonly hold?: { readonly until: number }
  readonly timing?: Timing
}

/**
 * `usage()` — the collector's own volume, by level.
 *
 * A budgeting aid and explicitly **not** the count of record: what counts is
 * what actually arrives at ingest, and a client self-report is not a
 * trust boundary. `isEstimate: true` is a literal so it cannot be unset.
 */
export interface UsageReport {
  readonly bytesByLevel: Readonly<Record<DetailLevel, number>>
  /**
   * The increment: **whole seconds, rounded down, one-second minimum, per
   * capture window.** A 4.9 s window contributes 4, a 200 ms window contributes
   * 1, and two 200 ms windows contribute 2 — the rounding is per window and
   * cannot be recovered from a session total, which is why the seconds are
   * counted rather than derived from a duration at the point of display.
   */
  readonly elevatedSeconds: number
  /** {@link UsageReport.elevatedSeconds} in the unit the ceiling is set in. */
  readonly elevatedMinutes: number
  readonly bytesPerElevatedMinute: number
  /** A budgeting aid. The billable meter is what arrives at ingest. */
  readonly isEstimate: true
}
