/**
 * `bun run bench:worker` — CPU per object of a worker's probe on a draft-14
 * 1080p60 session (`src/__tests__/support/worker-session.ts`), on V8.
 *
 * Four cases, each against the same session read with no hook: `baseline`,
 * the whole session at baseline; `raised`, at `headers`; `fires`, at
 * baseline with a 600 ms delivery gap every 30 s, so a dump every trigger cooldown
 * and 15 s at `headers` after it; `sizes`, at `headers+sizes`. Prints the
 * lowest run's ns per object less the lowest unhooked run's, the median of
 * the paired differences over the rounds, and a digest of what the case
 * posted, which stays the same while the output does. Never fails on a
 * number.
 *
 * Then the cost of one flight-recorder fire (the ring's re-parse and the
 * dump), its lowest and median over the rounds: with 30 s of the stream in
 * the ring, and with the ring full at its default 32 MB.
 *
 * Run under `node --expose-gc` so each run starts from a collected heap.
 * Env: `BENCH_SECONDS` (default 120), `ROUNDS` (15), `CHUNK` (bytes per read, 2048).
 */

import { createHash } from 'node:crypto'
import { runSession, type SessionOptions } from '../src/__tests__/support/worker-session.js'

const SECONDS = Number(process.env.BENCH_SECONDS ?? 120)
const ROUNDS = Number(process.env.ROUNDS ?? 15)
const CHUNK = Number(process.env.CHUNK ?? 2048)

const CASES: Record<string, Omit<SessionOptions, 'seconds'>> = {
  baseline: { level: 'baseline' },
  raised: { level: 'headers' },
  fires: { level: 'baseline', stallEveryMs: 30_000 },
  sizes: { level: 'headers+sizes' },
}

function digest(posts: readonly Record<string, unknown>[]): string {
  const h = createHash('sha256')
  for (const p of posts) {
    h.update(
      JSON.stringify(p, function (this: { byteLength?: number }, _k, v) {
        if (typeof v === 'bigint') return `${v}n`
        // A part's frames are its first `byteLength` bytes; the rest is the writer's slack.
        if (v instanceof ArrayBuffer) {
          return createHash('sha256')
            .update(new Uint8Array(v, 0, this.byteLength))
            .digest('hex')
        }
        return v
      }),
    )
  }
  return h.digest('hex').slice(0, 16)
}

const gc = (globalThis as { gc?: () => void }).gc

async function timed(o: SessionOptions): Promise<{ ms: number; objects: number; out: string }> {
  gc?.()
  const t0 = performance.now()
  const r = await runSession(o)
  const ms = performance.now() - t0
  if (r.errors.length > 0) console.error('errors:', r.errors.slice(0, 3))
  return { ms, objects: r.objects, out: o.unhooked ? '' : digest(r.posts) }
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b)
  return s[s.length >> 1] as number
}

const opts = (c: Omit<SessionOptions, 'seconds'>): SessionOptions => ({
  seconds: SECONDS,
  chunkBytes: CHUNK,
  ...c,
})

// Warm-up: one of each, untimed.
await runSession(opts({ unhooked: true }))
for (const c of Object.values(CASES)) await runSession(opts(c))

const samples: Record<string, number[]> = {}
const lows: Record<string, { on: number; off: number }> = {}
for (const name of Object.keys(CASES)) {
  samples[name] = []
  lows[name] = { on: Number.POSITIVE_INFINITY, off: Number.POSITIVE_INFINITY }
}
const digests: Record<string, string> = {}
let objects = 0
for (let r = 0; r < ROUNDS; r++) {
  for (const [name, c] of Object.entries(CASES)) {
    const off = await timed(opts({ ...c, unhooked: true }))
    const on = await timed(opts(c))
    objects = on.objects
    samples[name]?.push(((on.ms - off.ms) * 1e6) / on.objects)
    const low = lows[name] as { on: number; off: number }
    low.on = Math.min(low.on, on.ms)
    low.off = Math.min(low.off, off.ms)
    digests[name] = on.out
  }
}

console.log(`${SECONDS} s simulated, ${objects} objects, ${CHUNK} B reads, ${ROUNDS} rounds`)
for (const [name, xs] of Object.entries(samples)) {
  const low = lows[name] as { on: number; off: number }
  const best = ((low.on - low.off) * 1e6) / objects
  const perMin = (best * objects * (60 / SECONDS)) / 1e6
  console.log(
    `${name.padEnd(9)} lowest ${best.toFixed(0).padStart(6)} ns/object (${perMin.toFixed(1).padStart(5)} ms per simulated minute)   ` +
      `paired median ${median(xs).toFixed(0).padStart(6)}   out ${digests[name]}`,
  )
}

const at30: number[] = []
const full: number[] = []
for (let r = 0; r < ROUNDS; r++) {
  gc?.()
  await runSession({
    seconds: 35,
    chunkBytes: CHUNK,
    stallEveryMs: 60_000,
    onFire: (ms) => at30.push(ms),
  })
  gc?.()
  const fires: number[] = []
  await runSession({
    seconds: 110,
    chunkBytes: CHUNK,
    stallEveryMs: 30_000,
    onFire: (ms) => fires.push(ms),
  })
  full.push(...fires.slice(2))
}
const ms = (xs: number[]): string =>
  `lowest ${Math.min(...xs)
    .toFixed(1)
    .padStart(6)} ms   median ${median(xs).toFixed(1).padStart(6)} ms`
console.log(`fire, 30 s in the ring   ${ms(at30)}`)
console.log(`fire, ring full          ${ms(full)}`)
