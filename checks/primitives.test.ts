import {
  add, allocationSchema, currencyExponents, formatMoney,
  MomoError, money, moneySchema, positiveMoneySchema, subtract,
} from '@momo/contracts/primitives'
import * as fc from 'fast-check'
import { expect, test } from 'vitest'

const maximum = 9223372036854775807n

test('major units are parsed exactly using the configured exponent', () => {
  expect(currencyExponents).toEqual({ MWK: 2, ZMW: 2, TZS: 2, UGX: 0 })
  expect(money('10.1', 'MWK')).toEqual({ currency: 'MWK', minor: '1010' })
  expect(money('10', 'UGX')).toEqual({ currency: 'UGX', minor: '10' })
  expect(money('92233720368547758.07', 'ZMW').minor).toBe(String(maximum))
  expect(formatMoney(money('0.01', 'TZS'))).toBe('0.01')
  expect(formatMoney(money('0', 'MWK'))).toBe('0.00')
  expect(formatMoney(money('3', 'UGX'))).toBe('3')
})

test('rejects noncanonical values, lossy conversions and invalid precision', () => {
  for (const invalid of ['', ' 1', '1 ', '01', '.2', '1.', '-1', '+1', '1e9', '1.000', '1,000', '2\n']) {
    expect(() => money(invalid, 'MWK')).toThrow(MomoError)
    expect(moneySchema.safeParse({ currency: 'MWK', minor: invalid }).success).toBe(false)
  }
  expect(() => money('1.0', 'UGX')).toThrow(MomoError)
  expect(() => money('1', 'ABC')).toThrow(MomoError)
  expect(() => money('1', 'toString')).toThrow(MomoError)
  expect(() => money('92233720368547758.08', 'MWK')).toThrow(expect.objectContaining({ code: 'OVERFLOW' }))
  for (const minor of [1, 1n, 0.5, NaN, '9223372036854775808', '1'.repeat(10000)]) {
    expect(moneySchema.safeParse({ currency: 'MWK', minor }).success).toBe(false)
  }
  expect(moneySchema.safeParse({ ...money('0', 'MWK'), extra: true }).success).toBe(false)
  expect(positiveMoneySchema.safeParse(money('0', 'MWK')).success).toBe(false)
})

test('checked arithmetic rejects mismatches, negative results, invalid inputs and overflow', () => {
  const cent = money('0.01', 'MWK')
  const zero = money('0', 'MWK')
  expect(subtract(cent, cent)).toEqual(zero)
  expect(() => subtract(zero, cent)).toThrow(MomoError)
  expect(() => add(cent, money('1', 'UGX'))).toThrow(expect.objectContaining({ code: 'CURRENCY_MISMATCH' }))
  expect(() => add(cent, money('92233720368547758.07', 'MWK'))).toThrow(expect.objectContaining({ code: 'OVERFLOW' }))
  expect(() => add(cent, { currency: 'MWK', minor: '-1' })).toThrow(MomoError)
})

test('round trips canonical JSON and conserves minor units across checked addition and subtraction', () => {
  fc.assert(fc.property(
    fc.constantFrom(...Object.keys(currencyExponents)),
    fc.bigInt({ min: 0n, max: maximum }),
    fc.bigInt({ min: 0n, max: maximum }),
    (currency, a, b) => {
      const left = moneySchema.parse({ currency, minor: String(a) })
      const right = moneySchema.parse({ currency, minor: String(b) })
      expect(money(formatMoney(left), currency)).toEqual(left)
      if (a + b <= maximum) {
        expect(add(left, right).minor).toBe(String(a + b))
        expect(subtract(add(left, right), right)).toEqual(left)
      } else {
        expect(() => add(left, right)).toThrow(MomoError)
      }
    },
  ), { seed: 201, numRuns: 300 })
})

test('allocation shape checks include strict fields, destination uniqueness and percentage coverage', () => {
  const line = { walletId: 'a', amount: money('1', 'MWK') }
  const percent = { walletId: 'b', basisPoints: 9999 }
  for (const plan of [
    { kind: 'fixed', lines: [] },
    { kind: 'fixed', lines: [line, line] },
    { kind: 'fixed', lines: [{ ...line, amount: money('0', 'MWK') }] },
    { kind: 'waterfall', caps: [line], remainderWalletId: 'a' },
    { kind: 'percentage', lines: [percent] },
    { kind: 'percentage', lines: [percent, { walletId: 'c', basisPoints: 2 }] },
    { kind: 'weighted', lines: [{ walletId: 'a', weight: 1.5 }] },
    { kind: 'weighted', lines: [{ walletId: 'a', weight: Number.MAX_SAFE_INTEGER + 1 }] },
    { kind: 'template', templateId: 'a', version: 1, secret: true },
  ]) expect(allocationSchema.safeParse(plan).success).toBe(false)
})
