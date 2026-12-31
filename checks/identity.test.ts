import type { Command, Project, Write } from '@momo/contracts'
import { MomoError } from '@momo/contracts/primitives'
import { commandIdentity, parseCommand } from '@momo/core/identity'
import { expect, test } from 'vitest'

const tenant: Project = { applicationId: 'app', merchantId: 'merchant' }
const amount = { currency: 'MWK', minor: '10000' } as const
const maxFee = { currency: 'MWK', minor: '0' } as const
const intent = { amount, idempotencyKey: 'attempt-1' }
const payout = {
  ...intent, kind: 'payout', maxFee, walletId: 'savings', funding: { scope: 'direct' },
  beneficiaryId: 'recipient', reference: 'invoice-1', authorizationId: 'approval-1',
} as const
const allocation = {
  kind: 'waterfall',
  caps: [
    { walletId: 'operations', amount: { currency: 'MWK', minor: '4000' } },
    { walletId: 'reserve', amount: { currency: 'MWK', minor: '8000' } },
  ],
  remainderWalletId: 'savings',
} as const
const distribution = { ...intent, kind: 'allocate', allocation, from: 'income', connectionId: 'main' } as const
const commands = [
  payout,
  distribution,
  { ...intent, kind: 'collection', phone: '+12025550123', reference: 'charge-1', allocation,
    feeBearer: 'merchant', onMismatch: 'review' },
  { ...intent, kind: 'settlement', walletId: 'revenue', beneficiaryId: 'recipient', maxFee },
  { ...intent, kind: 'refund', originalId: 'payment-1', reference: 'refund-1' },
  { ...intent, kind: 'transfer', from: 'income', to: 'savings', connectionId: 'main' },
] satisfies (Command & Write)[]

test.each(commands)('accepts $kind and rejects missing write identity or client-supplied authority', command => {
  expect(parseCommand(command)).toEqual(command)
  expect(() => parseCommand({ ...command, idempotencyKey: undefined })).toThrow(MomoError)
  expect(() => parseCommand({ ...command, merchantId: 'untrusted' })).toThrow(MomoError)
})

test('object key order and omitted optional fields have no effect on retry identity', async () => {
  const original = await commandIdentity(tenant, payout)
  expect(original.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  const reordered = parseCommand({
    ...Object.fromEntries(Object.entries(payout).reverse()),
    amount: { minor: amount.minor, currency: amount.currency },
    reservationId: undefined,
  })
  expect(await commandIdentity(tenant, reordered)).toEqual(original)
})

test('key is scoped to the application, merchant and caller-supplied attempt', async () => {
  const identities = await Promise.all([
    commandIdentity(tenant, payout),
    commandIdentity({ ...tenant, applicationId: 'another-app' }, payout),
    commandIdentity({ ...tenant, merchantId: 'another-merchant' }, payout),
    commandIdentity(tenant, { ...payout, idempotencyKey: 'attempt-2' }),
  ])
  expect(new Set(identities.map(identity => identity.key)).size).toBe(identities.length)
  await expect(commandIdentity({ ...tenant, merchantId: '' }, payout)).rejects.toThrow(MomoError)
})

test('changed financial intent conflicts under the original scoped key', async () => {
  const original = await commandIdentity(tenant, payout)
  const variants: (Command & Write)[] = [
    { ...payout, amount: { ...amount, minor: '10001' } },
    { ...payout, amount: { ...amount, currency: 'ZMW' }, maxFee: { ...maxFee, currency: 'ZMW' } },
    { ...payout, beneficiaryId: 'another-recipient' },
    { ...payout, reference: 'invoice-2' },
    { ...payout, authorizationId: 'approval-2' },
    { ...payout, funding: { scope: 'direct', allowedConnectionIds: ['other'] } },
    { ...payout, maxFee: { ...maxFee, minor: '1' } },
    distribution,
  ]
  for (const variant of variants) {
    const id = await commandIdentity(tenant, variant)
    expect(id.key).toBe(original.key)
    expect(id.fingerprint).not.toBe(original.fingerprint)
  }
})

test('waterfall order is part of the signed-off allocation intent', async () => {
  const original = await commandIdentity(tenant, distribution)
  const reversed = await commandIdentity(tenant, {
    ...distribution, allocation: { ...allocation, caps: [...allocation.caps].reverse() },
  })
  expect(reversed.key).toBe(original.key)
  expect(reversed.fingerprint).not.toBe(original.fingerprint)
})

test('rejects malformed nested values before producing an identity', async () => {
  for (const malformed of [
    { ...payout, amount: { ...amount, minor: '0' } },
    { ...payout, amount: { ...amount, minor: '01' } },
    { ...payout, maxFee: { ...maxFee, currency: 'ZMW' } },
    { ...payout, funding: { scope: 'direct', allowedConnectionIds: [] } },
    { ...payout, beneficiaryId: ' ' },
    { ...payout, authorizationId: '' },
  ]) {
    expect(() => parseCommand(malformed)).toThrow(MomoError)
  }
  await expect(commandIdentity(tenant, { ...payout, idempotencyKey: '' })).rejects.toThrow(MomoError)
})

test('invalid inputs stay out of public error text and serialized diagnostics', () => {
  const marker = 'synthetic-sensitive-value'
  try {
    parseCommand({ ...payout, amount: { currency: marker, minor: marker }, [marker]: true })
  } catch (error) {
    expect(error).toBeInstanceOf(MomoError)
    expect(String(error).includes(marker)).toBe(false)
    expect(JSON.stringify(error).includes(marker)).toBe(false)
    return
  }
  throw Error('Expected invalid input to be rejected')
})

test('selected legs conserve principal before a fee ceiling is added', () => {
  const leg = { walletId: 'savings', amount }
  const funding = { scope: 'selected', legs: [leg] } as const
  expect(parseCommand({ ...payout, funding, maxFee: { ...maxFee, minor: '10' } }).kind).toBe('payout')
  for (const legs of [
    [leg, leg],
    [{ ...leg, amount: { ...amount, minor: '9999' } }],
    [{ ...leg, amount: { ...amount, currency: 'ZMW' } }],
  ]) {
    expect(() => parseCommand({ ...payout, funding: { ...funding, legs } })).toThrow(MomoError)
  }
  expect(() => parseCommand({
    ...payout, funding, maxFee: { ...maxFee, minor: '9223372036854775807' },
  })).toThrow(MomoError)
})

test('undefined optional remainders normalize to absent on the wire', () => {
  const plan = { kind: 'fixed', lines: [{ walletId: 'a', amount }] }
  expect(parseCommand({ ...distribution, allocation: { ...plan, remainderWalletId: undefined } }))
    .toStrictEqual({ ...distribution, allocation: plan })
})
