/**
 * The byte counts the run recorder sizes a run with, held to a BigInt
 * reference at every 7-bit boundary a run's fields reach.
 */

import { describe, expect, it } from 'vitest'
import { leb, zig } from '../../rollup/runs.js'

function lebRef(v: number | bigint): number {
  let n = 1
  for (let x = BigInt(v) >> 7n; x > 0n; x >>= 7n) n += 1
  return n
}

const zigRef = (v: number | bigint): number => {
  const b = BigInt(v)
  return lebRef(b < 0n ? -2n * b - 1n : 2n * b)
}

const around: bigint[] = [0n, 1n]
for (let s = 7n; s <= 64n; s += 7n) around.push((1n << s) - 1n, 1n << s, (1n << s) + 1n)
around.push(2n ** 52n, 2n ** 53n - 1n, 2n ** 53n, 2n ** 64n - 1n)

describe('a run’s field sizes', () => {
  it('match the BigInt reference, as numbers and as bigints', () => {
    for (const b of around) {
      for (const v of [b, -b, -b - 1n]) {
        expect(leb(v)).toBe(lebRef(v))
        expect(zig(v)).toBe(zigRef(v))
        if (v >= -(2n ** 53n) && v <= 2n ** 53n) {
          expect(leb(Number(v))).toBe(lebRef(v))
          expect(zig(Number(v))).toBe(zigRef(v))
        }
      }
    }
  })
})
