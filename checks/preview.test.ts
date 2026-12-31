import { expect, test } from 'vitest'
import { preview } from '../examples/preview'

test('the public SDK example preserves the v1 identity and Tili split', async () => {
  const { identity, lines } = await preview('+12025550123', 'fixture-001')
  expect(identity).toEqual({
    key: '328ba922fcbaa8acee62511b828e1d738d8d4649bbc91636538547d2045a961d',
    fingerprint: '8cfd221f5d5e548872f85b9c31b7262028f4ea81a56ab2bc3816beebf6498708',
  })
  expect(lines.map(({ walletId, amount }) => [walletId, amount.minor])).toEqual([
    ['savings', '1000000'], ['social', '300000'], ['repayments', '200000'],
  ])
})
