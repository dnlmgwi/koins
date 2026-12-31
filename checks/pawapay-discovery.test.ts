import { generateKeyPairSync } from 'node:crypto'
import { createPawaPay } from '@momo/pawapay'
import { createDiscovery } from '@momo/pawapay/discovery'
import { expect, test } from 'vitest'

const source = { connectionId: 'main', provider: 'pawapay', mode: 'pooled' } as const

function fixture(...replies: Response[]) {
  const calls: Request[] = []
  const provider = createPawaPay({ token: 'test', connectionId: 'main', fetch: async (url, init) => {
    calls.push(new Request(url, init))
    const reply = replies.shift()
    if (!reply) throw Error('Unexpected request')
    return reply
  } })
  return { provider, calls }
}

function config(operationTypes: unknown, currency = 'MWK') {
  return { countries: [{ country: 'MWI', providers: [{ provider: 'AIRTEL_MWI', currencies: [{ currency, operationTypes }] }] }] }
}
const open = { status: 'OPERATIONAL', decimalsInAmount: 'TWO_PLACES', minAmount: '1', maxAmount: '750000.5' }
const closed = { status: 'CLOSED', decimalsInAmount: 'NONE', minTransactionLimit: '5', maxTransactionLimit: '10' }

test('limits accept the schema map and both published array shapes', async () => {
  const shapes = [
    { DEPOSIT: open, PAYOUT: closed, NAME_LOOKUP: {} },
    [{ DEPOSIT: open }, { operationType: 'PAYOUT', ...closed }, { operationType: 'USSD_DEPOSIT', callbackUrl: 'x' }],
  ]
  for (const shape of shapes) {
    const { provider, calls } = fixture(Response.json(config(shape)), Response.json(config(shape)))
    const at = { country: 'MWI', network: 'AIRTEL_MWI', currency: 'MWK' }
    expect(await provider.discovery.limits('MWI')).toEqual([
      { ...at, kind: 'collection', status: 'OPERATIONAL', decimals: 2,
        min: { currency: 'MWK', minor: '100' }, max: { currency: 'MWK', minor: '75000050' } },
      { ...at, kind: 'payout', status: 'CLOSED', decimals: 0,
        min: { currency: 'MWK', minor: '500' }, max: { currency: 'MWK', minor: '1000' } },
    ])
    expect(calls[0]?.url).toBe('https://api.sandbox.pawapay.io/v2/active-conf?country=MWI')
    expect(await provider.capabilities(source)).toEqual(['collection'])
  }
})

test('discovery omits unsupported currencies and fails closed on malformed data', async () => {
  const { provider, calls } = fixture(
    Response.json(config({ DEPOSIT: open }, 'XOF')),
    Response.json(config({ DEPOSIT: { ...open, maxAmount: undefined } })),
    Response.json({ balances: [{ country: 'UGA', currency: 'UGX', balance: 'NaN', provider: '' }] }),
  )
  expect(await provider.discovery.limits()).toEqual([])
  await expect(provider.discovery.limits()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  await expect(provider.discovery.balances()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  await expect(provider.discovery.balances('MWI&x=1')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  await expect(provider.capabilities({ ...source, connectionId: 'other' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  expect(calls).toHaveLength(3)
})

test('balances and prediction return exact values', async () => {
  const { provider, calls } = fixture(
    Response.json({ balances: [
      { country: 'MWI', currency: 'MWK', balance: '21798.03', provider: '' },
      { country: 'MWI', currency: 'MWK', balance: '0', provider: 'TNM_MWI' },
      { country: 'UGA', currency: 'UGX', balance: '10798.03', provider: '' },
    ] }),
    Response.json({ country: 'MWI', provider: 'AIRTEL_MWI', phoneNumber: '265999000000' }),
    Response.json({ country: 'MWI', provider: 'AIRTEL_MWI', msisdn: '265999000000' }),
  )
  expect(await provider.discovery.balances('MWI')).toEqual([
    { country: 'MWI', currency: 'MWK', amount: { currency: 'MWK', minor: '2179803' } },
    { country: 'MWI', network: 'TNM_MWI', currency: 'MWK', amount: { currency: 'MWK', minor: '0' } },
    { country: 'UGA', currency: 'UGX', amount: null },
  ])
  const prediction = { country: 'MWI', network: 'AIRTEL_MWI', phone: '265999000000' }
  expect(await provider.discovery.predict('+265 999-000000')).toEqual(prediction)
  expect(await provider.discovery.predict('265999000000')).toEqual(prediction)
  expect(await calls[1]?.json()).toEqual({ phoneNumber: '+265 999-000000' })
})

test('public keys are cached, rotate, and cannot be used to flood pawaPay', async () => {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'pem', type: 'spki' })
  let calls = 0
  let clock = 0
  let ids = ['EC:1']
  let fail = true
  const { publicKey } = createDiscovery(async () => {
    calls++
    if (fail) throw Error('offline')
    return ids.map(id => ({ id, key }))
  }, () => clock)
  await expect(publicKey('EC:1')).rejects.toThrow('offline')
  fail = false
  clock += 60_000
  expect((await publicKey('EC:1'))?.type).toBe('public')
  ids = ['EC:1', 'EC:2']
  for (let i = 0; i < 20; i++) expect(await publicKey(i % 2 ? 'EC:2' : 'forged')).toBeUndefined()
  expect(calls).toBe(2)
  clock += 60_000
  expect((await publicKey('EC:2'))?.type).toBe('public')
  expect(calls).toBe(3)
  fail = true
  clock += 60_000
  await expect(publicKey('forged')).rejects.toThrow('offline')
  expect((await publicKey('EC:1'))?.type).toBe('public')

  // A failed or empty daily refresh keeps known keys. A successful one drops withdrawn keys.
  clock += 86_400_000
  expect((await publicKey('EC:1'))?.type).toBe('public')
  fail = false
  ids = []
  clock += 60_000
  expect((await publicKey('EC:1'))?.type).toBe('public')
  ids = ['EC:2']
  clock += 60_000
  expect(await publicKey('EC:1')).toBeUndefined()
})
