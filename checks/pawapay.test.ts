import type { Provider, ProviderRequest } from '@momo/core'
import { createPawaPay, PawaPayError } from '@momo/pawapay'
import { createTransport } from '@momo/pawapay/transport'
import { expect, test } from 'vitest'

const providerId = 'fa268859-c2de-4205-a6c6-49470ebb3567'
const originalProviderId = '1c5f4a47-fad8-4449-a49f-adcba56444a7'
const reference = 'charge-001'
const connectionId = 'main'
const phone = '265999000000'
const network = 'AIRTEL_MWI'
const accountDetails = { phoneNumber: phone, provider: network }
const party = { type: 'MMO', accountDetails }
const amount = { currency: 'MWK', minor: '1550' } as const
const base = { providerId, reference, connectionId, amount }
const collection = { ...base, kind: 'collection', phone, network } as const
const payout = { ...base, kind: 'payout', beneficiaryId: 'beneficiary-001', phone, network } as const
const refund = { ...base, kind: 'refund', originalProviderId } as const
const cases = [
  { request: collection, path: 'deposits', id: 'depositId', extra: { payer: party } },
  { request: payout, path: 'payouts', id: 'payoutId', extra: { recipient: party } },
  { request: refund, path: 'refunds', id: 'refundId', extra: { depositId: originalProviderId } },
] as const

// V2 responses use top-level submission statuses and a FOUND envelope for inquiries.
function found(data: Record<string, unknown>) {
  return Response.json({ status: 'FOUND', data: {
    status: 'COMPLETED', currency: 'MWK', amount: '15.50', country: 'MWI',
    clientReferenceId: reference, providerTransactionId: 'network-transaction',
    ...data,
  } })
}

function fixture(...replies: (Response | Error)[]) {
  const calls: Request[] = []
  const provider: Provider = createPawaPay({
    token: 'test',
    connectionId,
    fetch: async (url, init) => {
      calls.push(new Request(url, init))
      const reply = replies.shift()
      if (!reply || reply instanceof Error) throw reply ?? Error('Unexpected request')
      return reply
    },
  })
  return { provider, calls }
}

test.each(cases)('$path uses the supplied UUID, exact decimal, tenant and reference', async ({ request, path, id, extra }) => {
  const { provider, calls } = fixture(
    Response.json({ status: 'ACCEPTED', [id]: providerId }),
    found({ [id]: providerId, ...extra }),
  )
  expect(await provider.submit(request)).toEqual({ outcome: 'pending' })
  expect(await provider.status(request)).toMatchObject({
    outcome: 'paid', providerId, connectionId, amount, providerReference: 'network-transaction',
  })
  const endpoint = `https://api.sandbox.pawapay.io/v2/${path}`
  expect(calls.map(c => [c.method, c.url])).toEqual([['POST', endpoint], ['GET', `${endpoint}/${providerId}`]])
  for (const call of calls) {
    expect(call.headers.get('Authorization') === 'Bearer test').toBe(true)
    expect(call.redirect).toBe('manual')
  }
  const body = await calls[0]?.json()
  expect(body).toMatchObject({ [id]: providerId, clientReferenceId: reference, amount: '15.5', currency: 'MWK', ...extra })
  expect(body).not.toHaveProperty('beneficiaryId')
  expect(body).not.toHaveProperty('connectionId')
})

test.each(cases)('$path handles duplicates and authoritative rejection without resubmission', async ({ request, id }) => {
  const rejection = { status: 'REJECTED', [id]: providerId, failureReason: { failureCode: 'INVALID_CURRENCY', failureMessage: 'sensitive' } }
  const { provider, calls } = fixture(
    Response.json({ [id]: providerId, status: 'DUPLICATE_IGNORED' }),
    Response.json(rejection),
    Response.json({ ...rejection, [id]: originalProviderId }),
  )
  expect(await provider.submit(request)).toEqual({ outcome: 'pending' })
  expect(await provider.submit(request)).toEqual({ outcome: 'refused', code: 'INVALID_CURRENCY' })
  expect(await provider.submit(request)).toEqual({ outcome: 'unknown' })
  expect(calls).toHaveLength(3)
})

test('V4 a lost payout reply followed by late confirmation uses one send and only status inquiries', async () => {
  const data = { payoutId: providerId, recipient: party }
  const { provider, calls } = fixture(
    new Error('fixture connection lost'),
    Response.json({ status: 'NOT_FOUND' }),
    found({ ...data, status: 'IN_RECONCILIATION' }),
    found(data),
    found(data),
  )
  expect(await provider.submit(payout)).toEqual({ outcome: 'unknown' })
  expect(await provider.status(payout)).toEqual({ outcome: 'unknown', reason: 'not-found' })
  expect(await provider.status(payout)).toEqual({ outcome: 'pending' })
  const paid = await provider.status(payout)
  expect(paid.outcome).toBe('paid')
  expect(await provider.status(payout)).toEqual(paid)
  expect(calls.map(c => c.method)).toEqual(['POST', 'GET', 'GET', 'GET', 'GET'])
})

test.each([400, 401, 408, 409, 429, 503])('V9 HTTP %i cannot justify fallback even with a rejection body', async status => {
  const { provider, calls } = fixture(Response.json({
    payoutId: providerId, status: 'REJECTED', failureReason: { failureCode: 'INVALID_INPUT' },
  }, { status }))
  expect(await provider.submit(payout)).toEqual({ outcome: 'unknown' })
  expect(calls).toHaveLength(1)
})

test('V4 rejects wrong source and invalid request locally without a provider call', async () => {
  const { provider, calls } = fixture()
  const invalid: ProviderRequest[] = [
    { ...collection, connectionId: 'another' },
    { ...payout, providerId: '../another' },
    { ...refund, amount: { ...amount, minor: '0' } },
  ]
  for (const request of invalid) await expect(provider.submit(request)).rejects.toThrow(PawaPayError)
  await expect(provider.status({ ...payout, connectionId: 'another' })).rejects.toThrow(PawaPayError)
  expect(calls).toHaveLength(0)
})

test('V9 mismatched provider evidence cannot confirm or fail an unrelated request', async () => {
  const invalid = [
    { depositId: originalProviderId },
    { clientReferenceId: 'unrelated' },
    { amount: '15.51' },
    { amount: '15.501' },
    { currency: 'ZMW' },
    { payer: { ...party, accountDetails: { ...accountDetails, provider: 'TNM_MWI' } } },
    { payer: { ...party, accountDetails: { ...accountDetails, phoneNumber: '265999000001' } } },
    { depositId: originalProviderId, status: 'FAILED', failureReason: { failureCode: 'UNSPECIFIED_FAILURE' } },
  ]
  for (const mismatch of invalid) {
    const { provider } = fixture(found({ depositId: providerId, payer: party, ...mismatch }))
    expect(await provider.status(collection)).toEqual({ outcome: 'unknown' })
  }
  const { provider } = fixture(found({ refundId: providerId, depositId: providerId }))
  expect(await provider.status(refund)).toEqual({ outcome: 'unknown' })
})

test('V9 synthetic Tili sandbox state shapes preserve pending and definitive failure', async () => {
  const data = { depositId: providerId, payer: party }
  const { provider, calls } = fixture(
    found({ ...data, status: 'PROCESSING' }),
    found({ ...data, status: 'FAILED', failureReason: { failureCode: 'INSUFFICIENT_BALANCE', failureMessage: 'sensitive' } }),
    new Response('invalid json'),
    found({ ...data, status: 'NEW_UNKNOWN_STATE' }),
  )
  expect(await provider.status(collection)).toEqual({ outcome: 'pending' })
  expect(await provider.status(collection)).toEqual({ outcome: 'failed', code: 'INSUFFICIENT_BALANCE' })
  expect(await provider.status(collection)).toEqual({ outcome: 'unknown' })
  expect(await provider.status(collection)).toEqual({ outcome: 'unknown' })
  expect(calls).toHaveLength(4)
})

test('amounts follow the pawaPay pattern without losing integer zeros', async () => {
  for (const [minor, currency, expected] of [
    ['1000000', 'MWK', '10000'], ['1550', 'MWK', '15.5'], ['5', 'MWK', '0.05'], ['1000', 'UGX', '1000'],
  ] as const) {
    const { provider, calls } = fixture(Response.json({ depositId: providerId, status: 'ACCEPTED' }))
    await provider.submit({ ...collection, amount: { currency, minor } })
    expect(await calls[0]?.json()).toMatchObject({ amount: expected, currency })
  }
})

test('V4 incomplete evidence stays unknown', async () => {
  const { provider } = fixture(
    Response.json({ payoutId: providerId, status: 'REJECTED', failureReason: { failureCode: 'UNKNOWN_ERROR' } }),
    Response.json({ payoutId: providerId, status: 'REJECTED' }),
    found({ payoutId: providerId, recipient: party, clientReferenceId: undefined }),
    found({ payoutId: providerId, recipient: party, providerTransactionId: undefined }),
  )
  expect(await provider.submit(payout)).toEqual({ outcome: 'unknown' })
  expect(await provider.submit(payout)).toEqual({ outcome: 'unknown' })
  expect(await provider.status(payout)).toEqual({ outcome: 'unknown' })
  expect(await provider.status(payout)).toEqual({ outcome: 'unknown' })
})

test('a redirect is not followed and stays unknown', async () => {
  const { provider, calls } = fixture(new Response(null, { status: 307, headers: { Location: 'https://other.example' } }))
  expect(await provider.submit(payout)).toEqual({ outcome: 'unknown' })
  expect(calls).toHaveLength(1)
})

test('lookups accept padded zeros and a failure without a reason', async () => {
  const data = { depositId: providerId, payer: party }
  const { provider } = fixture(
    found({ ...data, currency: 'UGX', amount: '1000.00' }),
    found({ ...data, currency: 'UGX', amount: '1000.01' }),
    found({ ...data, status: 'FAILED' }),
  )
  const ugx = { ...collection, amount: { currency: 'UGX', minor: '1000' } } as const
  expect((await provider.status(ugx)).outcome).toBe('paid')
  expect((await provider.status(ugx)).outcome).toBe('unknown')
  expect(await provider.status(collection)).toEqual({ outcome: 'failed', code: 'UNSPECIFIED_FAILURE' })
})

test('a payout without a valid number is never sent', async () => {
  const { provider, calls } = fixture()
  await expect(provider.submit({ ...payout, phone: '' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  expect(calls).toHaveLength(0)
})

test('refunds confirm without depositId, and ENQUEUED is pending', async () => {
  const { provider } = fixture(
    found({ refundId: providerId }),
    found({ payoutId: providerId, recipient: party, status: 'ENQUEUED' }),
  )
  expect((await provider.status(refund)).outcome).toBe('paid')
  expect(await provider.status(payout)).toEqual({ outcome: 'pending' })
})

test('transport times out, redacts the cause and validates its configuration', async () => {
  const send = createTransport({ token: 'secret-token', timeoutMs: 5, fetch: (_url, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(Error('secret-token 265999000000')))
  }) })
  const error = await send('/v2/deposits', {}).catch(e => e)
  expect(error).toBeInstanceOf(PawaPayError)
  expect(error).toMatchObject({ code: 'TRANSPORT_ERROR', message: 'TRANSPORT_ERROR' })
  expect(error).not.toHaveProperty('cause')
  for (const bad of [{ token: '' }, { token: 'a\nb' }, { token: 'a', timeoutMs: 0 }]) {
    expect(() => createTransport(bad)).toThrow('INVALID_CONFIG')
  }
})
