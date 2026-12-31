import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { createPawaPay } from '@momo/pawapay'
import { createVerifier } from '@momo/pawapay/notifications'
import { expect, test } from 'vitest'

// Independent OpenSSL-backed fixture generator. No provider keys or network calls.
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const publicKey = await crypto.subtle.importKey('spki', keys.publicKey.export({format: 'der', type: 'spki'}),
  { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
const at = 1777000000
const options = {
  callbackUrl: 'https://merchant.example/hooks/pay?kind=mobile',
  resolveKey: async (id: string) => id === 'fixture:1' ? publicKey : undefined,
  now: () => at * 1000,
}
const verify = createVerifier('shared', options)
const providerId = '238ba43b-49db-4dc2-8759-0ad6bbec55eb'
const deposit = { depositId: providerId, status: 'COMPLETED' }

function notification(data: unknown = deposit, componentNames?: string[]) {
  const body = JSON.stringify(data, null, 2)
  const digest = `sha-512=:${createHash('sha512').update(body).digest('base64')}:`
  const date = new Date(at * 1000).toISOString()
  const values = new Map([
    ['@method', 'POST'], ['@authority', 'merchant.example'], ['@path', '/hooks/pay'],
    ['@query', '?kind=mobile'], ['signature-date', date], ['content-digest', digest], ['content-type', 'application/json'],
  ])
  const names = componentNames ?? Array.from(values.keys())
  const input = `(${names.map(n => JSON.stringify(n)).join(' ')});alg="ecdsa-p256-sha256";keyid="fixture:1";created=${at};expires=${at + 60}`
  const base = [...names.map(n => `"${n}": ${values.get(n)}`), `"@signature-params": ${input}`].join('\n')
  const signature = sign('sha256', Buffer.from(base), keys.privateKey).toString('base64')
  return new Request('https://internal.example/ingress', { method: 'POST', body, headers: {
    'Content-Digest': digest, 'Signature-Date': date, 'Content-Type': 'application/json',
    'Signature-Input': `other=("@path");alg="other", sig-pp=${input}`,
    Signature: `other=:YWJj:, sig-pp=:${signature}:`,
  } })
}

const invalid = { code: 'INVALID_NOTIFICATION' }
test('signed callbacks only return the configured lookup hint, including redeliveries', async () => {
  const request = notification()
  const hint = { connectionId: 'shared', providerId, kind: 'collection' }
  await expect(verify(request.clone())).resolves.toStrictEqual(hint)
  await expect(verify(request)).resolves.toStrictEqual(hint)
  await expect(verify(notification({ payoutId: providerId }))).resolves.toEqual({ ...hint, kind: 'payout' })
  await expect(verify(notification({ refundId: providerId, depositId: '9cf9167c-81ea-4774-9639-3764e113cdfb' })))
    .resolves.toEqual({ ...hint, kind: 'refund' })
})

test('rejects absent trust, unknown keys, wrong configured URL and expired signatures', async () => {
  for (const config of [undefined, { ...options, resolveKey: async () => undefined },
    { ...options, callbackUrl: 'https://other.example/hooks/pay?kind=mobile' },
    { ...options, now: () => (at + 60) * 1000 }, { ...options, now: () => (at - 70) * 1000 }]) {
    await expect(createVerifier('shared', config)(notification())).rejects.toMatchObject(invalid)
  }
})

test('requires digest and all URL components to be signed', async () => {
  const components = ['@method', '@authority', '@path', '@query', 'content-digest']
  for (const skip of components) {
    await expect(verify(notification(deposit, components.filter(n => n !== skip)))).rejects.toMatchObject(invalid)
  }
})

test('rejects tampering, duplicate signatures and ambiguous identifiers', async () => {
  const request = notification()
  await expect(verify(new Request(request.url, {
    method: 'POST', headers: request.headers, body: JSON.stringify(deposit),
  }))).rejects.toMatchObject(invalid)
  request.headers.set('signature-date', 'modified')
  await expect(verify(request)).rejects.toMatchObject(invalid)
  const duplicate = notification()
  duplicate.headers.append('Signature', 'sig-pp=:YWJj:')
  await expect(verify(duplicate)).rejects.toMatchObject(invalid)
  for (const data of [{}, { payoutId: providerId, depositId: providerId }, { depositId: 'invalid' }]) {
    await expect(verify(notification(data))).rejects.toMatchObject(invalid)
  }
})

test('a large additional signature does not block sig-pp', async () => {
  const request = notification()
  request.headers.append('Signature', `future=:${'A'.repeat(6200)}:`)
  request.headers.append('Signature-Input', 'future=("@path");alg="ml-dsa-65";keyid="EXAMPLE"')
  await expect(verify(request)).resolves.toMatchObject({ providerId })
})

test('hostile signature headers fail fast', async () => {
  for (const size of [16_000, 200_000]) {
    const request = notification()
    request.headers.set('Signature-Input', `sig-pp=()${' '.repeat(size)}"`)
    const start = performance.now()
    await expect(verify(request)).rejects.toMatchObject(invalid)
    expect(performance.now() - start).toBeLessThan(250)
  }
})

test('genuine signatures with short DER integers verify', async () => {
  let short = 0
  // About 0.8% of ECDSA signatures have an r or s below 32 bytes.
  for (let i = 0; i < 20_000 && short < 3; i++) {
    const request = notification()
    const der = Buffer.from(request.headers.get('signature')?.split('sig-pp=:')[1]?.slice(0, -1) ?? '', 'base64')
    const r = der[3] ?? 0
    if (r >= 32 && (der[5 + r] ?? 0) >= 32) continue
    short++
    await expect(verify(request)).resolves.toMatchObject({ providerId })
  }
  expect(short).toBe(3)
})

test('callbacks require POST and a consistent signature window', async () => {
  const request = notification()
  await expect(verify(new Request(request.url, { method: 'PUT', headers: request.headers, body: await request.clone().text() })))
    .rejects.toMatchObject(invalid)
  await expect(verify(notification({ payoutId: providerId, refundId: providerId }))).rejects.toMatchObject(invalid)
  expect(() => createVerifier('shared', { ...options, callbackUrl: 'not a url' })).toThrow('INVALID_CONFIG')
})

test('the provider verifies callbacks with keys fetched from pawaPay', async () => {
  const urls: string[] = []
  const key = keys.publicKey.export({ format: 'pem', type: 'spki' })
  const provider = createPawaPay({
    token: 'test', connectionId: 'shared', environment: 'production',
    notifications: { callbackUrl: options.callbackUrl, now: options.now },
    fetch: async url => {
      urls.push(String(url))
      return Response.json([{ id: 'fixture:1', key }])
    },
  })
  await expect(provider.verifyNotification(notification())).resolves.toMatchObject({ providerId })
  expect(urls).toEqual(['https://api.pawapay.io/v2/public-key/http'])
})
