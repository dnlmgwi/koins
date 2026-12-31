import type { Allocation, Line, Money } from '@momo/contracts'
import { previewAllocation } from '@momo/core/allocation'
import * as fc from 'fast-check'
import { expect, test } from 'vitest'

const mwk = (minor: bigint): Money => ({ currency: 'MWK', minor: `${minor}` })
const line = (walletId: string, minor: bigint): Line => ({ walletId, amount: mwk(minor) })

test('V1 assigns leftover units by wallet ID, preserving input order', () => {
  const lines = ['c', 'a', 'b'].map(walletId => ({ walletId, weight: 1 }))
  expect(previewAllocation(mwk(10000n), { kind: 'weighted', lines }))
    .toEqual([line('c', 3333n), line('a', 3334n), line('b', 3333n)])
  expect(previewAllocation(mwk(1n), { kind: 'weighted', lines })).toEqual([line('a', 1n)])
})

test('percentage treats the unassigned share as a participant in largest remainder rounding', () => {
  const lines = [{ walletId: 'a', basisPoints: 3000 }, { walletId: 'b', basisPoints: 3000 }]
  expect(previewAllocation(mwk(2n), { kind: 'percentage', lines, remainderWalletId: 'z' }))
    .toEqual([line('a', 1n), line('z', 1n)])
})

test('fixed amounts and ordered caps conserve funds without emitting zero postings', () => {
  const lines = [line('a', 80n), line('b', 50n)]
  expect(previewAllocation(mwk(130n), { kind: 'fixed', lines })).toEqual(lines)
  expect(previewAllocation(mwk(140n), { kind: 'fixed', lines, remainderWalletId: 'c' }))
    .toEqual([...lines, line('c', 10n)])
  const waterfall = { kind: 'waterfall', caps: lines, remainderWalletId: 'c' } as const
  expect(previewAllocation(mwk(140n), waterfall)).toEqual([...lines, line('c', 10n)])
  expect(previewAllocation(mwk(100n), waterfall)).toEqual([line('a', 80n), line('b', 20n)])
  expect(previewAllocation(mwk(1n), waterfall)).toEqual([line('a', 1n)])
})

test('invalid or unresolved plans are rejected before use', () => {
  const invalid: Allocation[] = [
    { kind: 'fixed', lines: [line('a', 99n)] },
    { kind: 'fixed', lines: [line('a', 101n)], remainderWalletId: 'b' },
    { kind: 'fixed', lines: [line('a', 1n)], remainderWalletId: 'a' },
    { kind: 'weighted', lines: [{ walletId: 'a', weight: 0 }] },
    { kind: 'weighted', lines: [{ walletId: 'a', weight: Number.MAX_SAFE_INTEGER + 1 }] },
    { kind: 'percentage', lines: [{ walletId: 'a', basisPoints: 9900 }] },
    { kind: 'percentage', lines: [{ walletId: 'a', basisPoints: 5001 }, { walletId: 'b', basisPoints: 5000 }] },
  ]
  for (const plan of invalid) {
    expect(() => previewAllocation(mwk(100n), plan)).toThrow(expect.objectContaining({ code: 'INVALID_ALLOCATION' }))
  }
  const mixed = [line('a', 100n), { walletId: 'b', amount: { currency: 'ZMW', minor: '1' } }] as const
  expect(() => previewAllocation(mwk(100n), { kind: 'waterfall', caps: mixed, remainderWalletId: 'z' }))
    .toThrow(expect.objectContaining({ code: 'CURRENCY_MISMATCH' }))
  expect(() => previewAllocation(mwk(1n), { kind: 'template', templateId: 'test', version: 1 }))
    .toThrow(expect.objectContaining({ code: 'TEMPLATE_UNRESOLVED' }))
  expect(() => previewAllocation(mwk(0n), { kind: 'fixed', lines: [line('a', 1n)] }))
    .toThrow(expect.objectContaining({ code: 'INVALID_MONEY' }))
})

test('V1 weighted allocations conserve all minor units and replay independently of order', () => {
  fc.assert(fc.property(
    fc.bigInt({ min: 1n, max: 9223372036854775807n }),
    fc.array(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 1, maxLength: 20 }),
    (total, weights) => {
      const lines = weights.map((weight, i) => ({ walletId: `w${i}`, weight }))
      const preview = () => previewAllocation(mwk(total), { kind: 'weighted', lines })
      const result = preview()
      expect(result).toEqual(preview())
      expect(result.reduce((sum, entry) => sum + BigInt(entry.amount.minor), 0n)).toBe(total)
      const divisor = weights.reduce((sum, weight) => sum + BigInt(weight), 0n)
      const awards = new Map(result.map(({ walletId, amount }) => [walletId, BigInt(amount.minor)]))
      for (const { walletId, weight } of lines) {
        const numerator = total * BigInt(weight)
        const award = awards.get(walletId) ?? 0n
        expect(award >= numerator / divisor && award <= (numerator + divisor - 1n) / divisor).toBe(true)
      }
      const reversed = previewAllocation(mwk(total), { kind: 'weighted', lines: [...lines].reverse() })
      expect(reversed).toEqual([...result].reverse())
    },
  ), { seed: 202, numRuns: 200 })
})

test('an allocation is bounded, so it can always be stored', () => {
  const lines = (count: number) => Array.from({ length: count }, (_, i) => ({ walletId: `w${i}`, weight: 1 }))
  const total = { currency: 'MWK', minor: '1000000' } as const
  expect(previewAllocation(total, { kind: 'weighted', lines: lines(1000) })).toHaveLength(1000)
  expect(() => previewAllocation(total, { kind: 'weighted', lines: lines(1001) })).toThrow()
})
