import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { setup } from '../apps/gateway/admin'
import { approverKeys, keys } from '@momo/gateway/keys'
import { createMomo, type MomoApiError, type Payout, signApproval } from '@momo/sdk'
import { copyDatabase, database, pool, startGateway, startRail } from './workerd/harness'

// The deployed configuration in real workerd, with the engine's limited login, over HTTP.
const mwk = (minor: number) => ({ currency: 'MWK', minor: `${minor}` })
let gateway: Awaited<ReturnType<typeof startGateway>>
let rail: Awaited<ReturnType<typeof startRail>>
const env = { DATABASE_URL: '', PAWAPAY_TOKEN: 'shared-pawapay', PAWAPAY_ENVIRONMENT: 'sandbox', PUBLIC_URL: 'https://momo.example', PAUSED: 'false' }
let owner = ''
let tili = ''
const admin = (...args: string[]) => keys(owner, args)
const key = (allow: string, ...more: string[]) => admin('create', '--app', 'tili', '--name', 'test', '--allow', allow, ...more)
const everything = 'read,collection,payout,transfer,allocate,wallet.manage,beneficiary.manage'

beforeAll(async () => {
  const server = await database()
  const name = await copyDatabase()
  owner = server.url(name)
  await setup(owner, 'x'.repeat(32), 'sandbox')
  await setup(owner, 'y'.repeat(32), 'sandbox') // Every start repeats it.
  rail = await startRail()
  env.DATABASE_URL = server.url(name, 'momo_engine')
  gateway = await startGateway(rail, env)
  tili = await key(everything)
}, 60_000)
afterAll(async () => { await gateway?.destroy(); rail?.close(); await (await database()).destroy() })

async function call(token: string, method: string, path: string, body?: unknown) {
  const response = await fetch(gateway.url + path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
  // biome-ignore lint/suspicious/noExplicitAny: replies are asserted by shape
  return { status: response.status, body: await response.json() as any, headers: response.headers }
}
const wallet = async (merchant: string, key = 'savings') =>
  (await call(tili, 'POST', `/v1/merchants/${merchant}/wallets`, { key, currency: 'MWK', type: 'hybrid' })).body.id as string
const collection = (walletId: string, minor: number, idempotencyKey: string) => ({
  kind: 'collection', amount: mwk(minor), phone: '+265999000000', reference: idempotencyKey, feeBearer: 'merchant', onMismatch: 'review', idempotencyKey,
  allocation: { kind: 'fixed', lines: [{ walletId, amount: mwk(minor) }] },
})
const payout = (walletId: string, minor: number, idempotencyKey: string, beneficiaryId = 'member') => ({
  kind: 'payout', walletId, amount: mwk(minor), maxFee: mwk(minor / 20), beneficiaryId, reference: idempotencyKey, funding: { scope: 'direct' }, idempotencyKey,
})
async function finish(merchant: string, id: string) {
  for (let i = 0; i < 300; i++) {
    const { body } = await call(tili, 'GET', `/v1/merchants/${merchant}/transactions/${id}`)
    if (['completed', 'failed', 'review'].includes(body.status)) return body
    // Alarms run at real speed here, so a callback moves the payment on, as it does in production.
    for (const [providerId, payment] of rail.payments) {
      if (payment.body.clientReferenceId !== body.reference) continue
      const [connection, headers, text] = rail.callback(providerId)
      await fetch(`${gateway.url}/hooks/${connection}`, { method: 'POST', headers, body: text })
    }
    await new Promise(done => setTimeout(done, 50))
  }
  throw Error(`Never finished. ${gateway.log()}`)
}

test('Tili collects and pays out through the API, and signed callbacks finish both', async () => {
  const savings = await wallet('chikondi')
  const base = '/v1/merchants/chikondi'
  // pawaPay keeps its charge, so nothing is credited until a wallet is there to pay it.
  expect(await call(tili, 'POST', `${base}/execute`, { ...collection(savings, 1000, 'c0'), feeBearer: 'customer' })).toMatchObject({ status: 422, body: { error: { code: 'UNSUPPORTED' } } })
  const early = await call(tili, 'POST', `${base}/execute`, collection(savings, 1000, 'c1'))
  expect(await finish('chikondi', early.body.id)).toMatchObject({ status: 'failed', code: 'INVALID_WALLET' })
  const fees = await wallet('chikondi', 'fees')
  const topUp = collection(savings, 5_000_000, 'charge-1')
  topUp.allocation.lines = [{ walletId: savings, amount: mwk(4_800_000) }, { walletId: fees, amount: mwk(200_000) }]
  const paidIn = await call(tili, 'POST', `${base}/execute`, topUp)
  expect(paidIn).toMatchObject({ status: 202, body: { applicationId: 'tili', merchantId: 'chikondi', kind: 'collection' } })
  expect(await finish('chikondi', paidIn.body.id)).toMatchObject({ status: 'completed', connectionId: 'shared-pawapay' })

  // Nobody unregistered can be paid.
  const stranger = await call(tili, 'POST', `${base}/execute`, payout(savings, 100_000, 'p0', 'stranger'))
  expect(await finish('chikondi', stranger.body.id)).toMatchObject({ status: 'failed', code: 'NOT_FOUND' })

  const member = { phone: '+265999000001', network: 'AIRTEL_MWI' }
  for (let i = 0; i < 2; i++) expect((await call(tili, 'PUT', `${base}/beneficiaries/member`, member)).status).toBe(200)
  expect(await call(tili, 'PUT', `${base}/beneficiaries/member`, { ...member, phone: '265999000002' })).toMatchObject({ status: 409, body: { error: { code: 'CONFLICT' } } })
  const requests = await Promise.all([1, 2, 3].map(() => call(tili, 'POST', `${base}/execute`, payout(savings, 1_000_000, 'loan-1'))))
  expect(new Set(requests.map(request => request.body.id)).size).toBe(1)
  expect(await finish('chikondi', requests[0]?.body.id)).toMatchObject({ status: 'completed' })
  expect([...rail.payments.values()].map(p => [p.amount, p.posts])).toEqual([[5_000_000, 1], [1_000_000, 1]])
  expect(await call(tili, 'POST', `${base}/execute`, payout(savings, 2_000_000, 'loan-1'))).toMatchObject({ status: 409 })

  const { body } = await call(tili, 'GET', `${base}/wallets/${savings}/balance`)
  expect(body.direct.available).toEqual(mwk(4_800_000 - 1_000_000 - 27_625))
  expect((await call(tili, 'GET', `${base}/wallets/${fees}/balance`)).body.direct.available).toEqual(mwk(200_000 - 166_500))
  expect((await call(tili, 'GET', `${base}/wallets/${savings}/statement`)).body.lines).toHaveLength(2)
}, 40_000)

test('the client covers the same path, and never turns a lost reply into an outcome', async () => {
  const group = createMomo({ baseURL: gateway.url, apiKey: tili }).merchant('sdk group/1')
  const wallet = await group.wallets.create({ key: 'savings', currency: 'MWK', type: 'hybrid', idempotencyKey: 'w' })
  expect((await group.wallets.balance(wallet.id)).direct.available).toEqual(mwk(0))
  expect((await group.wallets.statement(wallet.id, 'subtree')).lines).toEqual([])
  await group.registerBeneficiary('member', { phone: '+265999000001', network: 'AIRTEL_MWI' })
  // biome-ignore lint/suspicious/noExplicitAny: the helper returns plain JSON
  const command = collection(wallet.id, 1000, 'sdk-1') as any
  const sent = await group.execute(command)
  expect((await group.execute(command)).id).toBe(sent.id)
  expect((await group.get(sent.id)).id).toBe(sent.id)

  const failure = (work: Promise<unknown>) => work.then(() => { throw Error('expected a failure') }, (error: MomoApiError) => error)
  expect(await failure(group.execute({ ...command, reference: 'another charge' }))).toMatchObject({ status: 409, code: 'CONFLICT', retryable: false })
  const lost = createMomo({ baseURL: gateway.url, apiKey: tili, fetch: async (...args) => { await fetch(...args); throw Error('connection reset') } })
  expect(await failure(lost.merchant('sdk group/1').execute(command))).toMatchObject({ code: 'UNAVAILABLE', retryable: true })
  const proxy = createMomo({ baseURL: gateway.url, apiKey: tili, fetch: async () => new Response('<html>', { status: 409 }) })
  expect(await failure(proxy.merchant('x').get('y'))).toMatchObject({ code: 'UNAVAILABLE', retryable: true })
  expect(() => createMomo({ baseURL: 'http://momo.example', apiKey: tili })).toThrow('https')
})

test('a key reaches only its own application, merchants and permissions', async () => {
  const id = await wallet('mphatso')
  const rival = await admin('create', '--app', 'rival', '--name', 'r', '--allow', everything)
  const single = await key(everything, '--merchant', 'chikondi')
  const reader = await key('read')
  const balance = `/v1/merchants/mphatso/wallets/${id}/balance`
  expect((await call(tili, 'GET', balance)).status).toBe(200)
  expect((await call(reader, 'GET', balance)).status).toBe(200)
  expect((await call(rival, 'GET', balance)).status).toBe(404) // The same path is another tenant for another application.
  expect((await call(single, 'GET', balance)).status).toBe(403)
  const { body: { id: operation } } = await call(tili, 'POST', '/v1/merchants/mphatso/execute', collection(id, 1000, 'c'))
  for (const suffix of ['', '/resolve']) {
    const reply = await call(rival, suffix ? 'POST' : 'GET', `/v1/merchants/mphatso/transactions/${operation}${suffix}`, suffix ? { action: 'retry', reason: 'x' } : undefined)
    expect(reply.status).toBe(suffix ? 403 : 404)
  }
  expect((await call(tili, 'GET', `/v1/merchants/chikondi/transactions/${operation}`)).status).toBe(404)

  const denied: [string, string, unknown?][] = [
    ['POST', '/v1/merchants/mphatso/wallets', { key: 'x', currency: 'MWK', type: 'hybrid' }],
    ['PUT', '/v1/merchants/mphatso/beneficiaries/me', { phone: '265999000009', network: 'AIRTEL_MWI' }],
    ['POST', '/v1/merchants/mphatso/execute', payout(id, 1000, 'steal')],
    ['POST', '/v1/merchants/mphatso/execute', collection(id, 1000, 'charge')],
    ['POST', `/v1/merchants/mphatso/transactions/${operation}/resolve`, { action: 'abandon', reason: 'x' }],
  ]
  for (const [method, path, body] of denied) expect(await call(reader, method, path, body), path).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN' } } })
  // Naming the authority in the request changes nothing.
  expect((await call(tili, 'POST', '/v1/merchants/mphatso/execute', { ...collection(id, 1000, 'd'), applicationId: 'rival' })).status).toBe(422)
})

test('a payout key cannot pay past the limits or change them', async () => {
  const savings = await wallet('limited')
  const fees = await wallet('limited', 'fees')
  const base = '/v1/merchants/limited'
  const command = collection(savings, 1_000_000, 'in')
  command.allocation.lines = [{ walletId: savings, amount: mwk(900_000) }, { walletId: fees, amount: mwk(100_000) }]
  await finish('limited', (await call(tili, 'POST', `${base}/execute`, command)).body.id)
  await call(tili, 'PUT', `${base}/beneficiaries/member`, { phone: '265999000001', network: 'AIRTEL_MWI' })
  const limits = { currency: 'MWK', timezone: 'Africa/Blantyre', daily: '150000' }
  expect((await call(tili, 'GET', `${base}/limits`)).status).toBe(404)
  expect((await call(tili, 'PUT', `${base}/limits`, { ...limits, expectedVersion: 0 })).status).toBe(403)
  const manager = createMomo({ baseURL: gateway.url, apiKey: await key('read,policy.manage') }).merchant('limited')
  expect(await manager.limits.set({ ...limits, daily: '150000' }, 0)).toMatchObject({ version: 1 })
  expect((await call(await key('policy.manage'), 'PUT', `${base}/limits`, { ...limits, expectedVersion: 0 })).status).toBe(409)

  const pay = async (id: string) => finish('limited', (await call(tili, 'POST', `${base}/execute`, payout(savings, 100_000, id))).body.id)
  expect(await pay('l1')).toMatchObject({ status: 'completed' })
  expect(await pay('l2')).toMatchObject({ status: 'failed', code: 'LIMIT_EXCEEDED' })
  expect(await manager.limits.get()).toMatchObject({ version: 1, daily: '150000', used: { daily: '100000' } })
}, 40_000)

test('a payout above the threshold needs a signature for exactly that payout', async () => {
  const savings = await wallet('approved')
  const fees = await wallet('approved', 'fees')
  const spare = await wallet('approved', 'spare')
  const base = '/v1/merchants/approved'
  const fund = collection(savings, 1_000_000, 'in-approved')
  fund.allocation.lines = [{ walletId: savings, amount: mwk(900_000) }, { walletId: fees, amount: mwk(100_000) }]
  await finish('approved', (await call(tili, 'POST', `${base}/execute`, fund)).body.id)
  await call(tili, 'PUT', `${base}/beneficiaries/member`, { phone: '265999000001', network: 'AIRTEL_MWI' })
  await createMomo({ baseURL: gateway.url, apiKey: await key('policy.manage') }).merchant('approved')
    .limits.set({ currency: 'MWK', timezone: 'Africa/Blantyre', approvalAbove: '100000' }, 0)

  const pair = () => generateKeyPairSync('ed25519')
  const add = (publicKey: KeyObject, app = 'tili') => approverKeys(owner, ['add', '--app', app, '--name', 'quorum', '--public-key', publicKey.export({ format: 'der', type: 'spki' }).toString('base64')])
  const pem = (privateKey: KeyObject) => privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const quorum = pair()
  const id = await add(quorum.publicKey)
  const { idempotencyKey, ...command } = payout(savings, 200_000, 'large')
  const approval = { merchantId: 'approved', idempotencyKey, command: command as Payout, phone: '+265999000001', network: 'AIRTEL_MWI' }
  const sign = (more: Partial<Parameters<typeof signApproval>[1]> = {}, by = { id, privateKeyPem: pem(quorum.privateKey) }) => signApproval(by, { ...approval, ...more })
  const send = (token?: unknown, more = {}) => call(tili, 'POST', `${base}/execute`, { ...command, idempotencyKey, approval: token, ...more })
  const good = await sign()

  expect(await send()).toMatchObject({ status: 403, body: { error: { code: 'APPROVAL_REQUIRED', retryable: false } } })
  const stranger = pair()
  const rival = pair()
  const [body = '', signature = ''] = good.split('.')
  const raised = Buffer.from(Buffer.from(body, 'base64url').toString().replace('200000', '900000')).toString('base64url')
  const refused: Record<string, [unknown, object?]> = {
    'another amount': [good, { amount: mwk(200_001) }],
    'another wallet': [good, { walletId: spare }],
    'another recipient': [good, { beneficiaryId: 'thief' }],
    'another fee ceiling': [good, { maxFee: mwk(20_000) }],
    'another payment': [good, { idempotencyKey: 'large-2' }],
    'another merchant': [await sign({ merchantId: 'chikondi' })],
    'another phone number': [await sign({ phone: '265999000666' })],
    'another network': [await sign({ network: 'TNM_MWI' })],
    'edited after signing': [`${raised}.${signature}`, { amount: mwk(900_000) }],
    expired: [await sign({ expiresAt: new Date(Date.now() - 1000) })],
    'valid for too long': [await sign({ expiresAt: new Date(Date.now() + 2 * 86_400_000) })],
    'wrong key': [await sign({}, { id, privateKeyPem: pem(stranger.privateKey) })],
    'another application': [await sign({}, { id: await add(rival.publicKey, 'rival'), privateKeyPem: pem(rival.privateKey) })],
    nonsense: ['x.y'],
  }
  for (const [name, [token, more]] of Object.entries(refused)) {
    expect(await send(token, more), name).toMatchObject({ status: 403, body: { error: { code: 'APPROVAL_INVALID' } } })
  }
  expect((await send(5)).status).toBe(422)

  // None of that used up the idempotency key. Several sends of the approved payout make one payment.
  const sent = await Promise.all([1, 2, 3].map(() => send(good)))
  expect(new Set(sent.map(reply => reply.body.id)).size).toBe(1)
  expect(await finish('approved', sent[0]?.body.id)).toMatchObject({ status: 'completed' })
  expect([...rail.payments.values()].filter(payment => payment.body.clientReferenceId === 'large').map(payment => payment.posts)).toEqual([1])

  await approverKeys(owner, ['revoke', id])
  expect((await send()).status).toBe(202) // A repeat of an accepted payout needs no new approval.
  expect((await send(await sign({ idempotencyKey: 'later' }), { idempotencyKey: 'later' })).body.error.code).toBe('APPROVAL_INVALID')
  // At or below the threshold nothing is needed.
  expect((await call(tili, 'POST', `${base}/execute`, payout(savings, 100_000, 'small'))).status).toBe(202)
  await expect(approverKeys(owner, ['add', '--app', 'tili', '--name', 'x', '--public-key', 'AAAA'])).rejects.toThrow('Ed25519')
}, 40_000)

test('missing, wrong, revoked and expired keys are refused at once', async () => {
  const path = '/v1/merchants/chikondi/wallets/x/balance'
  const token = await key('read')
  const [, id = ''] = token.split('_')
  expect((await call(token, 'GET', path)).status).toBe(404)
  const wrong = `${token.slice(0, -1)}${token.endsWith('A') ? 'Q' : 'A'}`
  for (const bad of ['', 'nonsense', wrong, `momo_${'0'.repeat(16)}_${token.split('_').slice(2).join('_')}`]) {
    expect(await call(bad, 'GET', path), bad).toMatchObject({ status: 401, body: { error: { code: 'UNAUTHENTICATED' } } })
  }
  await admin('revoke', id)
  expect((await call(token, 'GET', path)).status).toBe(401)
  await expect(admin('revoke', id)).rejects.toThrow('No active key')

  const old = await key('read', '--days', '1')
  const sql = pool(owner)
  await sql.query("UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [old.split('_')[1]])
  expect((await call(old, 'GET', path)).status).toBe(401)
  const { rows } = await sql.query('SELECT * FROM api_keys')
  expect(JSON.stringify(rows)).not.toContain(token.slice(22))
  await sql.end()
  expect(await admin('list')).toMatch(/revoked[\s\S]*expired/)
  await expect(admin('create', 'chikondi', '--app', 'tili', '--name', 'x', '--allow', 'read')).rejects.toThrow('Usage')
  await expect(key('everything')).rejects.toThrow('Permissions:')
})

test('bad requests get a stable code, and never echo or log customer data', async () => {
  const id = await wallet('chikondi')
  const path = '/v1/merchants/chikondi/execute'
  expect(await call(tili, 'POST', path, '{"kind":')).toMatchObject({ status: 422, body: { error: { code: 'INVALID_COMMAND', retryable: false } } })
  expect((await call(tili, 'POST', path, 'null')).status).toBe(403)
  expect((await call(tili, 'POST', path, { ...collection(id, 1000, 'e'), phone: '265999111222x' })).status).toBe(422)
  const { idempotencyKey: _, ...keyless } = collection(id, 1000, 'f')
  expect((await call(tili, 'POST', path, keyless)).status).toBe(422)
  expect(await call(tili, 'POST', path, 'x'.repeat(300_000))).toMatchObject({ status: 413, body: { error: { code: 'TOO_LARGE' } } })
  expect((await call(tili, 'GET', '/v1/nothing')).status).toBe(404)
  expect((await call('', 'POST', path, '{"kind":')).status).toBe(401) // The key is checked before the body is read.
  const member = { phone: '265999111222', network: 'AIRTEL_MWI' }
  expect((await call(tili, 'PUT', '/v1/merchants/chikondi/beneficiaries/a%00b', member)).status).toBe(422)

  const sql = pool(owner)
  await sql.query('ALTER TABLE beneficiaries RENAME TO broken')
  const down = await call(tili, 'PUT', '/v1/merchants/chikondi/beneficiaries/a', member)
  await sql.query('ALTER TABLE broken RENAME TO beneficiaries')
  await sql.end()
  expect(down).toMatchObject({ status: 503, body: { error: { code: 'UNAVAILABLE', retryable: true, requestId: down.headers.get('x-request-id') } } })
  expect(gateway.log()).not.toMatch(/265999|momo_[0-9a-f]{16}_/)
})

test('a forged callback is refused, and only the private socket can start repair', async () => {
  // Correctly built but wrongly signed, so each one needs pawaPay's key. A flood must not become a flood of our own requests.
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const before = rail.keyRequests
  for (let i = 0; i < 20; i++) {
    const [, headers, body] = rail.callback(crypto.randomUUID(), privateKey, 'shared-pawapay')
    expect((await fetch(`${gateway.url}/hooks/shared-pawapay`, { method: 'POST', headers, body })).status).toBe(401)
  }
  expect(rail.keyRequests - before).toBeLessThanOrEqual(1)
  expect(rail.keyRequests).toBeGreaterThan(0)
  expect((await fetch(`${gateway.url}/hooks/other`, { method: 'POST', body: '{}' })).status).toBe(404)
  expect(await (await fetch(gateway.internal)).text()).toBe('ok')
  expect((await fetch(`${gateway.url}/health`)).status).toBe(200)
})

test('sandbox balances can never be paid out in production', async () => {
  await expect(setup(owner, 'z'.repeat(32), 'production')).rejects.toThrow('holds sandbox money')
  const production = await startGateway(rail, { ...env, PAWAPAY_ENVIRONMENT: 'production' })
  try {
    const reply = await fetch(`${production.url}/v1/merchants/chikondi/transactions/x`, { headers: { authorization: `Bearer ${tili}` } })
    expect(reply.status).toBe(503)
    expect((await fetch(production.internal)).status).toBe(500)
  } finally {
    await production.destroy()
  }
})
