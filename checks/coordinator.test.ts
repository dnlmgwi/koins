import { MomoError } from '@momo/contracts/primitives'
import type { Collection, Money, Payout } from '@momo/contracts'
import type { Observation, Provider, ProviderRequest } from '@momo/contracts/ports'
import { type Alert, type Connection, createCoordinator, type OperationRecord } from '@momo/core/coordinator'
import { createLedger } from '@momo/core/ledger'
import { createPawaPay } from '@momo/pawapay'
import { expect, test } from 'vitest'
import { malawi } from '@momo/pawapay/rates'

type OperationStore = Map<string, OperationRecord>
const project = { applicationId: 'tili', merchantId: 'chikondi' }
const actor = { ...project, principalId: 'tili-server', kind: 'service' } as const
const mwk = (minor: number): Money => ({ currency: 'MWK', minor: `${BigInt(minor)}` })
const network = 'AIRTEL_MWI'
const phone = '265999000000'
const HOUR = 3_600_000
type Reply = Observation | Error | 'hang'
class Crash extends Error {}

/** A scripted provider. Unscripted calls fail the test instead of guessing. */
function rail(connectionId: string) {
  const submits: Reply[] = []
  const statuses: Reply[] = []
  const sent: ProviderRequest[] = []
  const asked: ProviderRequest[] = []
  async function answer(queue: Reply[], request: ProviderRequest): Promise<Observation> {
    const reply = queue.shift()
    if (reply === undefined) throw Error(`Unscripted ${connectionId} call`)
    if (reply === 'hang') return new Promise(() => {})
    if (reply instanceof Error) throw reply
    return 'providerId' in reply ? { ...reply, providerId: request.providerId, connectionId: request.connectionId, amount: request.amount } : reply
  }
  const provider: Provider = {
    capabilities: async () => ['collection', 'payout'],
    submit: request => { sent.push(request); return answer(submits, request) },
    status: request => { asked.push(request); return answer(statuses, request) },
    verifyNotification: async request => await request.json(),
  }
  return { provider, submits, statuses, sent, asked }
}
const paid: Observation = { outcome: 'paid', providerId: '', connectionId: '', amount: mwk(0), providerReference: 'n1' }
const reversed: Observation = { ...paid, outcome: 'reversed' }
const pending: Observation = { outcome: 'pending' }
const unknown: Observation = { outcome: 'unknown' }
const notFound: Observation = { outcome: 'unknown', reason: 'not-found' }
const refused: Observation = { outcome: 'refused', code: 'PROVIDER_TEMPORARILY_UNAVAILABLE' }

async function setup(ids = ['main'], store: OperationStore = new Map(), extra: Partial<Connection> = {}) {
  const clock = { now: Date.parse('2027-01-01T08:00:00Z') }
  const rails = Object.fromEntries(ids.map(id => [id, rail(id)]))
  const sources = ids.map(connectionId => ({ connectionId, provider: 'pawapay', mode: 'pooled' as const }))
  const ledger = createLedger({ sources, now: () => clock.now })
  const [savings = '', social = '', fees = ''] = ['savings', 'social', 'fees'].map(key => ledger.createWallet(project, { key, currency: 'MWK', type: 'hybrid' }).id)
  const alerts: Alert[] = []
  const contact = { phone, network }
  const connections = sources.map((source): Connection => ({ source, provider: rails[source.connectionId]?.provider as Provider, rates: malawi, ...extra }))
  const start = (over: Partial<Parameters<typeof createCoordinator>[0]> = {}) => createCoordinator({
    ledger, connections, store, now: () => clock.now, resolveBeneficiary: async () => ({ ...contact }), resolveNetwork: async () => network,
    feeWallet: () => fees, onAlert: alert => alerts.push(alert), ...over,
  })
  const fund = async (walletId: string, minor: number, connectionId = 'main') => {
    const id = crypto.randomUUID()
    const command: Collection = { kind: 'collection', amount: mwk(minor), phone, reference: id, feeBearer: 'customer', onMismatch: 'review', allocation: { kind: 'fixed', lines: [{ walletId, amount: mwk(minor) }] } }
    const request: ProviderRequest = { kind: 'collection', providerId: id, connectionId, amount: mwk(minor), reference: id, phone, network }
    await ledger.post({ ...project, operationId: id, planVersion: '1', connectionId, command, estimatedFee: mwk(0), evidence: { request, observation: { outcome: 'paid', providerId: id, connectionId, amount: mwk(minor), providerReference: 'x' } } })
  }
  const free = (id: string) => ['posted', 'reserved', 'available'].map(k => Number(ledger.balance(project, id).direct[k as 'posted'].minor))
  const main = rails.main as ReturnType<typeof rail>
  return { clock, rails, main, ledger, savings, social, fees, alerts, contact, connections, store, start, fund, free }
}
const payout = (walletId: string, minor: number, more: Partial<Payout> = {}): Payout => ({
  kind: 'payout', walletId, amount: mwk(minor), maxFee: mwk(1000), beneficiaryId: 'member', reference: 'loan-1', funding: { scope: 'direct' }, ...more,
})
const collection = (walletId: string, minor: number, more: Partial<Collection> = {}): Collection => ({
  kind: 'collection', amount: mwk(minor), phone: `+${phone}`, reference: 'charge-1', feeBearer: 'merchant', onMismatch: 'review',
  allocation: { kind: 'fixed', lines: [{ walletId, amount: mwk(minor) }] }, ...more,
})

test('a payout reserves, sends once, confirms by status and charges the estimated fee', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k1', payout(t.savings, 10_000))
  expect(await c.accept(actor, 'k1', payout(t.savings, 10_000))).toEqual({ operationId })
  await expect(c.accept(actor, 'k1', payout(t.savings, 10_001))).rejects.toMatchObject({ code: 'CONFLICT' })
  t.main.submits.push(pending)
  await c.resume(operationId)
  expect(await c.get(project, operationId)).toMatchObject({ status: 'processing', connectionId: 'main', reference: 'loan-1' })
  expect(t.free(t.savings)).toEqual([20_000, 11_000, 9000])
  expect(await c.runDue()).toEqual({ ran: 0, errors: 0 })
  t.clock.now += 5000
  t.main.statuses.push(paid)
  await c.runDue()
  expect(await c.get(project, operationId)).toMatchObject({ status: 'completed', journalId: expect.any(String) })
  expect(t.free(t.savings)).toEqual([9723, 0, 9723])
  expect(t.main.sent).toHaveLength(1)
  await expect(c.get({ ...project, merchantId: 'other' }, operationId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

test('a collection freezes its template and fee, and warns when the fee wallet runs low', async () => {
  const t = await setup()
  await t.fund(t.fees, 100_000)
  let share = 6000
  const c = t.start({ resolveTemplate: async () => ({ kind: 'percentage', lines: [{ walletId: t.savings, basisPoints: share }], remainderWalletId: t.social }) })
  const { operationId } = await c.accept(actor, 'k', collection(t.savings, 1_500_000, { allocation: { kind: 'template', templateId: 'dues', version: 3 } }))
  share = 1
  t.main.submits.push(pending)
  t.main.statuses.push(paid)
  await c.resume(operationId)
  await c.resume(operationId)
  expect([t.savings, t.social, t.fees].map(id => t.free(id)[0])).toEqual([900_000, 600_000, 50_050])
  expect(t.alerts).toMatchObject([{ type: 'fee-wallet-low', amount: mwk(50_050) }])

  const bad = collection('missing', 100)
  await expect(c.accept(actor, 'bad', bad)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(t.main.sent).toHaveLength(1)
})

test('V4 a lost reply, duplicate callbacks and late success use one send and one journal', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(unknown)
  await c.resume(operationId)
  expect((await c.get(project, operationId)).status).toBe('unknown')
  // An edit to the contact cannot strand or redirect the payment.
  t.contact.phone = '265999999999'
  t.main.statuses.push(notFound, unknown)
  for (let i = 0; i < 2; i++) { t.clock.now += HOUR; await c.runDue() }
  expect(t.free(t.savings)[1]).toBe(11_000)

  const { providerId = '' } = t.main.sent[0] ?? {}
  const callback = (id = providerId) => new Request('https://merchant.example/hook', { method: 'POST', body: JSON.stringify({ kind: 'payout', providerId: id, connectionId: 'main' }) })
  t.main.statuses.push(paid, paid)
  expect(await Promise.all([c.notify('main', callback()), c.notify('main', callback())])).toEqual([{ matched: true }, { matched: true }])
  expect(await c.notify('main', callback('someone-else'))).toEqual({ matched: false })
  expect((await c.get(project, operationId)).status).toBe('completed')
  expect(t.main.sent).toHaveLength(1)
  expect(new Set(t.main.asked.map(r => 'phone' in r && r.phone))).toEqual(new Set([phone]))
  expect(t.ledger.journals()).toHaveLength(2)

  // A later reversal posts once, however often it is reported.
  t.main.statuses.push(reversed)
  await c.notify('main', callback())
  await c.notify('main', callback())
  expect((await c.get(project, operationId)).status).toBe('reversed')
  expect(t.free(t.savings)).toEqual([19_723, 0, 19_723])
  expect(t.ledger.journals()).toHaveLength(3)
})

test('V3 V4 a crash at every save, ledger call or provider call never sends or posts twice', async () => {
  for (const kind of ['payout', 'collection'] as const) {
    let finished = false
    for (let crashAt = 1; !finished; crashAt++) {
      const store: OperationStore = new Map()
      const t = await setup(['main'], store)
      await t.fund(t.savings, 20_000)
      await t.fund(t.fees, 20_000)
      let steps = 0
      let armed = true
      const tick = () => { if (armed && ++steps === crashAt) { armed = false; throw new Crash() } }
      const crashing: OperationStore = new Proxy(store, {
        get(target, name) {
          if (name === 'set') return (id: string, op: never) => { tick(); target.set(id, op); tick(); return target }
          const value = Reflect.get(target, name)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      // Fail both before the call and after it took effect, which is a lost reply.
      const lossy = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A) => {
        tick()
        const result = await call(...args)
        tick()
        return result
      }
      const ledger = { ...t.ledger, reserve: lossy(t.ledger.reserve), transition: lossy(t.ledger.transition), post: lossy(t.ledger.post) }
      const command = kind === 'payout' ? payout(t.savings, 10_000) : collection(t.savings, 10_000)
      const first = t.start({ ledger, store: crashing })
      t.main.submits.push(pending)
      t.main.statuses.push(paid, paid)
      let id = ''
      try {
        id = (await first.accept(actor, 'k', command)).operationId
        await first.resume(id)
        t.clock.now += 5000
        await first.runDue()
      } catch (error) {
        expect(error).toBeInstanceOf(Crash)
      }
      finished = armed
      armed = false

      // A new process sees only the store and the ledger. The client retries with the same key.
      const second = t.start({ store })
      id = (await second.accept(actor, 'k', command)).operationId
      for (let i = 0; i < 6 && (await second.get(project, id)).status !== 'completed'; i++) { t.clock.now += 60_000; await second.runDue() }
      const label = `${kind} crash ${crashAt}`
      expect((await second.get(project, id)).status, label).toBe('completed')
      expect(t.main.sent.length, label).toBeLessThanOrEqual(1)
      expect(t.ledger.journals(), label).toHaveLength(3)
      expect(t.free(t.savings), label).toEqual(kind === 'payout' ? [9723, 0, 9723] : [30_000, 0, 30_000])
      expect(crashAt).toBeLessThan(80)
    }
  }
})

test('a process that dies mid-send is recovered by status only', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push('hang')
  void c.resume(operationId)
  await expect.poll(() => t.main.sent.length).toBe(1)
  const next = t.start()
  t.main.statuses.push(paid)
  await next.runDue()
  expect((await next.get(project, operationId)).status).toBe('completed')
  expect(t.main.sent).toHaveLength(1)
})

test('V5 no single source can fund 650k, so nothing is sent', async () => {
  const t = await setup(['main', 'b', 'c'])
  await t.fund(t.savings, 400_000)
  await t.fund(t.savings, 300_000, 'b')
  await t.fund(t.savings, 200_000, 'c')
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 650_000, { maxFee: mwk(20_000) }))
  await c.resume(operationId)
  expect(await c.get(project, operationId)).toMatchObject({ status: 'failed', code: 'INSUFFICIENT_FUNDS' })
  expect(Object.values(t.rails).flatMap(r => r.sent)).toHaveLength(0)
  expect(t.free(t.savings)).toEqual([900_000, 0, 900_000])
})

test('V5 only a first-send refusal moves to another permitted source', async () => {
  const t = await setup(['main', 'b', 'c'])
  for (const id of ['main', 'b', 'c']) await t.fund(t.savings, 20_000, id)
  const c = t.start()
  const funding = { scope: 'direct', allowedConnectionIds: ['main', 'b'] } as const
  const first = await c.accept(actor, 'k', payout(t.savings, 10_000, { funding }))
  t.main.submits.push(refused)
  t.rails.b?.submits.push(refused)
  await c.resume(first.operationId)
  expect(await c.get(project, first.operationId)).toMatchObject({ status: 'failed', code: 'PROVIDER_TEMPORARILY_UNAVAILABLE', planVersion: '2' })
  expect([t.main.sent.length, t.rails.b?.sent.length, t.rails.c?.sent.length]).toEqual([1, 1, 0])
  expect(t.main.sent[0]?.providerId).not.toBe(t.rails.b?.sent[0]?.providerId)
  expect(t.free(t.savings)[1]).toBe(0)

  // Failure after acceptance, and any unknown, never moves on.
  const second = await c.accept(actor, 'k2', payout(t.savings, 10_000))
  t.main.submits.push(pending)
  t.main.statuses.push({ outcome: 'failed', code: 'RECIPIENT_NOT_FOUND' })
  await c.resume(second.operationId)
  await c.resume(second.operationId)
  expect(await c.get(project, second.operationId)).toMatchObject({ status: 'failed', code: 'RECIPIENT_NOT_FOUND' })
  expect(t.rails.b?.sent).toHaveLength(1)
})

test('a payment still missing after a day waits for a person, who may retry or abandon it', async () => {
  for (const action of ['retry', 'abandon'] as const) {
    const t = await setup()
    await t.fund(t.savings, 20_000)
    const c = t.start()
    const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
    const decide = () => c.resolve(project, operationId, { action, principalId: 'treasurer', reason: 'checked the dashboard' })
    t.main.submits.push(unknown)
    await c.resume(operationId)
    await expect(decide()).rejects.toMatchObject({ code: 'CONFLICT' })
    for (let i = 0; i < 60 && (await c.get(project, operationId)).status !== 'review'; i++) {
      t.clock.now += HOUR
      t.main.statuses.splice(0, 9, notFound)
      await c.runDue()
    }
    expect(await c.get(project, operationId)).toMatchObject({ status: 'review', code: 'NOT_FOUND_AT_PROVIDER' })
    expect(t.free(t.savings)[1]).toBe(11_000)
    expect(await c.runDue()).toEqual({ ran: 0, errors: 0 })

    if (action === 'retry') {
      // A refused retry says nothing about the first send, so the hold stays.
      t.main.submits.push(refused)
      t.main.statuses.splice(0, 9, notFound)
      expect(await decide()).toEqual({ applied: true })
      expect((await c.get(project, operationId)).status).toBe('unknown')
      expect(t.free(t.savings)[1]).toBe(11_000)
      expect(t.main.sent[1]).toEqual(t.main.sent[0])
      t.main.statuses.splice(0, 9, paid)
      await c.resume(operationId)
      expect((await c.get(project, operationId)).status).toBe('completed')
    } else {
      t.main.statuses.splice(0, 9, notFound)
      await decide()
      expect(await c.get(project, operationId)).toMatchObject({ status: 'failed', code: 'ABANDONED' })
      expect(t.free(t.savings)).toEqual([20_000, 0, 20_000])
      // No callback arrives. The slow recheck still finds it.
      t.main.statuses.splice(0, 9, notFound, paid)
      for (let i = 0; i < 2; i++) { t.clock.now += 6 * HOUR; await c.runDue() }
      expect(await c.get(project, operationId)).toMatchObject({ status: 'review', code: 'LATE_PAYMENT' })
      expect(t.alerts.map(a => a.type)).toEqual(['review', 'late-payment', 'review'])
    }
  }
})

test('strategies, subtree funding and connected balances choose a source before sending', async () => {
  const t = await setup(['main', 'b'])
  const child = t.ledger.createWallet(project, { key: 'child', currency: 'MWK', type: 'account', parentId: t.savings }).id
  await t.fund(t.savings, 6000)
  await t.fund(child, 6000)
  await t.fund(t.savings, 50_000, 'b')
  const c = t.start()
  const go = async (key: string, funding: Payout['funding'], id: string) => {
    const { operationId } = await c.accept(actor, key, payout(t.savings, 9000, { funding }))
    t.rails[id]?.submits.push(pending)
    await c.resume(operationId)
    return (await c.get(project, operationId)).connectionId
  }
  expect(await go('rich', { scope: 'direct', strategy: 'highest-balance' }, 'b')).toBe('b')
  expect(await go('tree', { scope: 'subtree', order: 'children-first' }, 'main')).toBe('main')
  expect([t.free(child)[1], t.free(t.savings)[1]]).toEqual([6000, 14_000])

  // Outside withdrawals drained the connected account, whatever the ledger says.
  const owned = { connectionId: 'own', provider: 'pawapay', mode: 'connected', owner: project } as const
  const ledger = createLedger({ sources: [owned] })
  const wallet = ledger.createWallet(project, { key: 'w', currency: 'MWK', type: 'account' }).id
  const own = rail('own')
  const seed: Collection = collection(wallet, 50_000, { feeBearer: 'customer' })
  const request: ProviderRequest = { kind: 'collection', providerId: 'seed', connectionId: 'own', amount: seed.amount, reference: seed.reference, phone, network }
  await ledger.post({ ...project, operationId: 'seed', planVersion: '1', connectionId: 'own', command: seed, estimatedFee: mwk(0), evidence: { request, observation: { outcome: 'paid', providerId: 'seed', connectionId: 'own', amount: seed.amount, providerReference: 'x' } } })
  const d = t.start({ ledger, store: new Map(), connections: [{ source: owned, provider: own.provider, rates: malawi, balance: async () => mwk(5) }] })
  const { operationId } = await d.accept(actor, 'k', payout(wallet, 9000))
  await d.resume(operationId)
  expect(await d.get(project, operationId)).toMatchObject({ status: 'failed', code: 'INSUFFICIENT_FUNDS' })
  expect(own.sent).toHaveLength(0)
})

test('fees above the ceiling and outages before sending never reach the provider', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const high = await c.accept(actor, 'fee', payout(t.savings, 10_000, { maxFee: mwk(276) }))
  await c.resume(high.operationId)
  expect(await c.get(project, high.operationId)).toMatchObject({ status: 'failed', code: 'FEE_TOO_HIGH' })

  let down = true
  const flaky = t.start({ resolveBeneficiary: async () => { if (down) throw Error('directory offline'); return { phone, network } } })
  const { operationId } = await flaky.accept(actor, 'k', payout(t.savings, 10_000))
  await expect(flaky.resume(operationId)).rejects.toThrow('directory offline')
  down = false
  t.clock.now += 5000
  t.main.submits.push(pending)
  await flaky.runDue()
  expect((await flaky.get(project, operationId)).status).toBe('processing')
  for (const command of [payout(t.savings, 1, { reservationId: 'r' }), { kind: 'refund', originalId: 'x', amount: mwk(1), reference: 'r' } as const]) {
    await expect(c.accept(actor, 'later', command)).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  }
})

test('internal transfers settle in one step and a refused one changes nothing', async () => {
  const t = await setup()
  await t.fund(t.savings, 100)
  const c = t.start()
  const move = async (key: string, minor: number) => {
    const { operationId } = await c.accept(actor, key, { kind: 'transfer', from: t.savings, to: t.fees, amount: mwk(minor), connectionId: 'main' })
    await c.resume(operationId)
    return await c.get(project, operationId)
  }
  expect(await move('a', 60)).toMatchObject({ status: 'completed' })
  expect(await move('b', 60)).toMatchObject({ status: 'failed', code: 'INSUFFICIENT_FUNDS' })
  expect([t.free(t.savings)[0], t.free(t.fees)[0]]).toEqual([40, 60])
})

test('the real pawaPay adapter drives a collection and a payout end to end', async () => {
  const t = await setup()
  await t.fund(t.fees, 10_000)
  const posts: string[] = []
  const records = new Map<string, Record<string, unknown>>()
  const provider = createPawaPay({ token: 'test', connectionId: 'main', fetch: async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === '/v2/active-conf') {
      const open = { status: 'OPERATIONAL', decimalsInAmount: 'TWO_PLACES', minAmount: '1', maxAmount: '750000' }
      return Response.json({ countries: [{ country: 'MWI', providers: [{ provider: network, currencies: [{ currency: 'MWK', operationTypes: { DEPOSIT: open, PAYOUT: open } }] }] }] })
    }
    if (init?.method === 'POST') {
      posts.push(path)
      const body = JSON.parse(String(init.body))
      const id = body.depositId ?? body.payoutId
      records.set(`${path}/${id}`, { ...body, status: 'COMPLETED', providerTransactionId: 'net-1' })
      return Response.json({ depositId: body.depositId, payoutId: body.payoutId, status: 'ACCEPTED' })
    }
    const data = records.get(path)
    return Response.json(data ? { status: 'FOUND', data } : { status: 'NOT_FOUND' })
  } })
  const c = t.start({ connections: [{ source: { connectionId: 'main', provider: 'pawapay', mode: 'pooled' }, provider, rates: malawi }] })
  for (const [key, command] of [['in', collection(t.savings, 100_000)], ['out', payout(t.savings, 50_000, { maxFee: mwk(1500) })]] as const) {
    const { operationId } = await c.accept(actor, key, command)
    await c.resume(operationId)
    await c.resume(operationId)
    expect(await c.get(project, operationId)).toMatchObject({ status: 'completed' })
  }
  expect(posts).toEqual(['/v2/deposits', '/v2/payouts'])
  expect([t.free(t.savings), t.free(t.fees)[0]]).toEqual([[48_618, 0, 48_618], 6670])
})

async function untilReview(t: Awaited<ReturnType<typeof setup>>, c: ReturnType<typeof createCoordinator>, operationId: string, reply: Reply) {
  for (let i = 0; i < 80 && (await c.get(project, operationId)).status !== 'review'; i++) {
    t.clock.now += HOUR
    t.main.statuses.splice(0, 9, reply)
    await c.runDue()
  }
  expect((await c.get(project, operationId)).status).toBe('review')
}

test('abandoning asks the provider first and never frees money for a payment that arrived', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(unknown)
  await c.resume(operationId)
  await untilReview(t, c, operationId, notFound)
  const abandon = { action: 'abandon', principalId: 'treasurer', reason: 'not on the dashboard' } as const
  await expect(c.resolve({ ...project, merchantId: 'other' }, operationId, abandon)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(c.resolve(project, operationId, { ...abandon, reason: ' ' })).rejects.toMatchObject({ code: 'INVALID_COMMAND' })
  t.main.statuses.splice(0, 9, paid, paid)
  expect(await c.resolve(project, operationId, abandon)).toEqual({ applied: false })
  expect((await c.get(project, operationId)).status).toBe('completed')
  expect(t.free(t.savings)).toEqual([9723, 0, 9723])
  expect(t.store.get(operationId)?.interventions).toEqual([])
})

test('unreachable providers lead to review, which still settles on its own', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(unknown)
  await c.resume(operationId)
  await untilReview(t, c, operationId, Error('offline'))
  expect((await c.get(project, operationId)).code).toBe('UNRESOLVED')
  t.clock.now += 6 * HOUR
  t.main.statuses.splice(0, 9, paid)
  await c.runDue()
  expect((await c.get(project, operationId)).status).toBe('completed')
  // A failed recheck of a finished payment schedules nothing.
  t.main.statuses.push(Error('offline'))
  await expect(c.resume(operationId)).rejects.toThrow('offline')
  t.clock.now += 100 * HOUR
  expect(await c.runDue()).toEqual({ ran: 0, errors: 0 })
})

test('downtime replans a short gap and refuses to send after a long one', async () => {
  for (const [gap, expected] of [[11 * 60_000, 'processing'], [72 * HOUR, 'failed']] as const) {
    for (const kind of ['payout', 'collection'] as const) {
      const t = await setup(['main', 'b'])
      await t.fund(t.savings, 20_000)
      await t.fund(t.savings, 20_000, 'b')
      await t.fund(t.fees, 90_000)
      const ledger = { ...t.ledger, reserve: async () => { throw new Crash() } }
      const down = t.start({ ledger, ...(kind === 'collection' ? { resolveNetwork: async () => { throw new Crash() } } : {}) })
      const { operationId } = await down.accept(actor, 'k', kind === 'payout' ? payout(t.savings, 10_000) : collection(t.savings, 10_000))
      await expect(down.resume(operationId)).rejects.toBeInstanceOf(Crash)
      t.clock.now += gap
      t.main.submits.push(pending)
      const up = t.start()
      await up.runDue()
      expect(await up.get(project, operationId)).toMatchObject({ status: expected, ...(expected === 'failed' ? { code: 'EXPIRED' } : { connectionId: 'main' }) })
      expect(t.main.sent).toHaveLength(expected === 'failed' ? 0 : 1)
      expect(t.free(t.savings)[1]).toBe(expected === 'failed' || kind === 'collection' ? 0 : 11_000)
    }
  }
})

test('work on one operation is serialized, and wake-ups are armed before sending', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const events: string[] = []
  const c = t.start({ scheduler: { wakeAt: async at => { events.push(`wake +${(Date.parse(at) - t.clock.now) / 1000}s, sent ${t.main.sent.length}`) } } })
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(pending)
  t.main.statuses.push(pending)
  await Promise.all([c.resume(operationId), c.resume(operationId)])
  expect(t.main.sent).toHaveLength(1)
  expect(events.slice(0, 3)).toEqual(['wake +0s, sent 0', 'wake +60s, sent 0', 'wake +5s, sent 1'])
})

test('a refusal found by lookup, and any refused collection, ends without another source', async () => {
  const t = await setup(['main', 'b'])
  for (const id of ['main', 'b']) await t.fund(t.savings, 20_000, id)
  await t.fund(t.fees, 90_000)
  const c = t.start()
  const out = await c.accept(actor, 'out', payout(t.savings, 10_000))
  t.main.submits.push(pending, refused)
  t.main.statuses.push(refused)
  await c.resume(out.operationId)
  await c.resume(out.operationId)
  const into = await c.accept(actor, 'in', collection(t.savings, 10_000))
  await c.resume(into.operationId)
  for (const { operationId } of [out, into]) expect(await c.get(project, operationId)).toMatchObject({ status: 'failed', code: 'PROVIDER_TEMPORARILY_UNAVAILABLE' })
  expect(t.rails.b?.sent).toHaveLength(0)
  const limited = await c.accept(actor, 'limited', collection(t.savings, 10_000, { allowedConnectionIds: ['b'] }))
  t.rails.b?.submits.push(pending)
  await c.resume(limited.operationId)
  expect((await c.get(project, limited.operationId)).connectionId).toBe('b')
})

test('a paid reply to a send is confirmed by lookup, and unpostable evidence goes to review', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(paid)
  t.main.statuses.push({ ...paid, fee: mwk(1001) } as Observation)
  await c.resume(operationId)
  expect(t.main.asked).toHaveLength(1)
  expect(await c.get(project, operationId)).toMatchObject({ status: 'review', code: 'EVIDENCE_MISMATCH' })
  expect(t.free(t.savings)).toEqual([20_000, 11_000, 9000])
  expect(t.alerts.map(a => a.type)).toEqual(['review'])
})

test('cheapest wins, foreign accounts are skipped, and a blocked dispatch frees its hold', async () => {
  const t = await setup(['main', 'b'])
  for (const id of ['main', 'b']) await t.fund(t.savings, 20_000, id)
  const [main, b] = t.connections
  if (!main || !b) throw Error('setup')
  const cheap = { version: '2', rates: [{ network, kind: 'payout' as const, partsPerMillion: 1 }] }
  const priced = t.start({ connections: [main, { ...b, rates: cheap }] })
  const one = await priced.accept(actor, 'one', payout(t.savings, 9000, { funding: { scope: 'direct', strategy: 'cheapest' } }))
  t.rails.b?.submits.push(pending)
  await priced.resume(one.operationId)
  expect((await priced.get(project, one.operationId)).connectionId).toBe('b')

  const foreign = t.start({ connections: [{ ...main, source: { ...main.source, mode: 'connected', owner: { ...project, merchantId: 'other' } }, balance: async () => mwk(1e6) }] })
  const two = await foreign.accept(actor, 'two', payout(t.savings, 9000))
  await foreign.resume(two.operationId)
  expect(await foreign.get(project, two.operationId)).toMatchObject({ status: 'failed', code: 'NOT_FOUND' })

  const transition: typeof t.ledger.transition = input => input.to === 'in-flight' ? Promise.reject(new MomoError('INSUFFICIENT_FUNDS')) : t.ledger.transition(input)
  const blocked = t.start({ ledger: { ...t.ledger, transition }, connections: [main] })
  const three = await blocked.accept(actor, 'three', payout(t.savings, 9000))
  await blocked.resume(three.operationId)
  expect(await blocked.get(project, three.operationId)).toMatchObject({ status: 'failed', code: 'INSUFFICIENT_FUNDS' })
  expect(t.main.sent).toHaveLength(0)
  expect(t.free(t.savings)[1]).toBe(10_000)
})

test('a second or interrupted decision cannot send while an abandonment releases the hold', async () => {
  for (const interrupted of [false, true]) {
    const t = await setup()
    await t.fund(t.savings, 20_000)
    let broken = false
    const transition: typeof t.ledger.transition = input => broken ? Promise.reject(new Crash()) : t.ledger.transition(input)
    const c = t.start({ ledger: { ...t.ledger, transition } })
    const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
    t.main.submits.push(unknown)
    await c.resume(operationId)
    await untilReview(t, c, operationId, notFound)
    t.main.statuses.splice(0, 9, notFound, notFound)
    const decide = (action: 'retry' | 'abandon') => c.resolve(project, operationId, { action, principalId: action, reason: 'checked' })
    broken = interrupted
    const results = interrupted
      ? [...await Promise.allSettled([decide('abandon')]), ...await Promise.allSettled([decide('retry')])]
      : await Promise.allSettled([decide('abandon'), decide('retry')])
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } })
    broken = false
    t.clock.now += 6 * HOUR
    await c.runDue()
    expect(await c.get(project, operationId)).toMatchObject({ status: 'failed', code: 'ABANDONED' })
    expect(t.main.sent).toHaveLength(1)
    expect(t.free(t.savings)[1]).toBe(0)
  }
})

test('a retry cannot send a payout after payouts were stopped', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(unknown)
  await c.resume(operationId)
  await untilReview(t, c, operationId, notFound)
  const retry = () => { t.main.statuses.splice(0, 9, notFound, notFound); return c.resolve(project, operationId, { action: 'retry', principalId: 'p', reason: 'r' }) }
  const limits = { currency: 'MWK', timezone: 'UTC' }
  t.ledger.setLimits(project, { ...limits, perPayout: '0' }, 0, 'p')
  await expect(retry()).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
  expect(t.main.sent).toHaveLength(1)
  t.ledger.setLimits(project, limits, 1, 'p')
  await retry()
  expect(t.main.sent).toHaveLength(2)
})

test('a reversal callback is not lost to a failed lookup or a pending posting', async () => {
  for (const pendingPost of [false, true]) {
    const t = await setup()
    await t.fund(t.savings, 20_000)
    let broken = pendingPost
    const post: typeof t.ledger.post = input => broken ? Promise.reject(new Crash()) : t.ledger.post(input)
    const c = t.start({ ledger: { ...t.ledger, post }, onAlert: async () => { throw Error('pager down') } })
    const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
    t.main.submits.push(pending)
    t.main.statuses.push(paid)
    await c.resume(operationId)
    await c.resume(operationId).catch(() => undefined)
    expect((await c.get(project, operationId)).status).toBe(pendingPost ? 'posting' : 'completed')
    broken = false
    const { providerId } = t.main.sent[0] ?? {}
    const callback = new Request('https://merchant.example/hook', { method: 'POST', body: JSON.stringify({ kind: 'payout', providerId, connectionId: 'main' }) })
    t.main.statuses.push(unknown, Error('offline'), reversed)
    await c.notify('main', callback)
    expect((await c.get(project, operationId)).status).toBe('completed')
    for (let i = 0; i < 2; i++) { t.clock.now += 60_000; await c.runDue() }
    expect((await c.get(project, operationId)).status).toBe('reversed')
    t.clock.now += 100 * HOUR
    expect(await c.runDue()).toEqual({ ran: 0, errors: 0 })
  }
})

test('a ledger that keeps failing to post raises review instead of retrying silently', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  let broken = true
  const post: typeof t.ledger.post = input => broken ? Promise.reject(new Crash()) : t.ledger.post(input)
  const c = t.start({ ledger: { ...t.ledger, post } })
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(pending)
  t.main.statuses.push(paid)
  await c.resume(operationId)
  await c.resume(operationId).catch(() => undefined)
  t.clock.now += 25 * HOUR
  expect(await c.runDue()).toEqual({ ran: 1, errors: 1 })
  expect(await c.get(project, operationId)).toMatchObject({ status: 'review', code: 'UNRESOLVED' })
  expect(t.alerts.map(a => a.type)).toEqual(['review'])
  broken = false
  await c.resume(operationId)
  expect((await c.get(project, operationId)).status).toBe('completed')
})

test('a refused decision leaves no unhandled rejection', async () => {
  const seen: unknown[] = []
  const listen = (reason: unknown) => { seen.push(reason) }
  process.on('unhandledRejection', listen)
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  await expect(c.resolve(project, operationId, { action: 'retry', principalId: 'p', reason: 'r' })).rejects.toMatchObject({ code: 'CONFLICT' })
  await new Promise(done => setTimeout(done, 5))
  process.off('unhandledRejection', listen)
  expect(seen).toEqual([])
})

test('a settled review that crashes while posting again is still scheduled', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  let broken = true
  const post: typeof t.ledger.post = input => broken ? Promise.reject(new Crash()) : t.ledger.post(input)
  const c = t.start({ ledger: { ...t.ledger, post } })
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(pending)
  t.main.statuses.push(paid)
  await c.resume(operationId)
  await c.resume(operationId).catch(() => undefined)
  t.clock.now += 25 * HOUR
  await c.runDue()
  expect((await c.get(project, operationId)).status).toBe('review')
  // Stop dead once posting is saved again, before the error handler can run.
  const frozen: OperationStore = new Map(t.store)
  const dying = t.start({ store: new Proxy(t.store, { get(target, name) {
    if (name === 'set') return (id: string, op: never) => { target.set(id, op); if (!frozen.has('done')) { frozen.set('done', op); frozen.set(id, structuredClone(op)) } return target }
    const value = Reflect.get(target, name)
    return typeof value === 'function' ? value.bind(target) : value
  } }), ledger: { ...t.ledger, post } })
  await dying.resume(operationId).catch(() => undefined)
  frozen.delete('done')
  expect(frozen.get(operationId)?.status).toBe('posting')
  broken = false
  const next = t.start({ store: frozen })
  await next.runDue()
  expect((await next.get(project, operationId)).status).toBe('completed')
})

test('a reversal is still found when the first check after a callback comes days later', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start()
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  t.main.submits.push(pending)
  t.main.statuses.push(paid, Error('offline'), unknown, reversed)
  await c.resume(operationId)
  await c.resume(operationId)
  const { providerId } = t.main.sent[0] ?? {}
  const callback = new Request('https://merchant.example/hook', { method: 'POST', body: JSON.stringify({ kind: 'payout', providerId, connectionId: 'main' }) })
  await expect(c.notify('main', callback)).rejects.toThrow('offline')
  t.clock.now += 72 * HOUR
  await c.runDue()
  expect(t.alerts.map(a => a.type)).toEqual(['review'])
  t.clock.now += 6 * HOUR
  await c.runDue()
  expect((await c.get(project, operationId)).status).toBe('reversed')
})

test('a retried accept arms a wake-up that failed, and abandoned payments are watched from the decision', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const wakes: string[] = []
  let down = true
  const c = t.start({ scheduler: { wakeAt: async at => { if (down) throw Error('scheduler offline'); wakes.push(at) } } })
  await expect(c.accept(actor, 'k', payout(t.savings, 10_000))).rejects.toThrow('scheduler offline')
  down = false
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  expect(wakes).toHaveLength(1)

  t.main.submits.push(unknown)
  await c.resume(operationId)
  await untilReview(t, c, operationId, notFound)
  t.clock.now += 31 * 24 * HOUR
  t.main.statuses.splice(0, 9, notFound, notFound, notFound, reversed)
  await c.resolve(project, operationId, { action: 'abandon', principalId: 'treasurer', reason: 'gone' })
  for (let i = 0; i < 3; i++) { t.clock.now += 6 * HOUR; await c.runDue() }
  expect(await c.get(project, operationId)).toMatchObject({ status: 'review', code: 'LATE_PAYMENT' })
  expect(t.alerts.map(a => a.type)).toEqual(['review', 'late-payment', 'review'])
})

test('storage restored from an older backup repeats the same provider ID', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const first = t.start()
  const { operationId } = await first.accept(actor, 'k', payout(t.savings, 9000))
  const backup: OperationStore = new Map(structuredClone([...t.store]))
  t.main.submits.push(pending, pending)
  await first.resume(operationId)
  // The restored copy predates the send, so it reserves in a ledger that has not seen it either.
  const restored = await setup()
  await restored.fund(restored.savings, 20_000)
  const command = backup.get(operationId)
  if (command?.command.kind !== 'payout') throw Error('setup')
  command.command.walletId = restored.savings
  restored.main.submits.push(pending)
  await restored.start({ store: backup }).resume(operationId)
  expect(restored.main.sent[0]?.providerId).toBe(t.main.sent[0]?.providerId)
  expect(t.main.sent[0]?.providerId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('paused operations send nothing, and expire instead of sending late', async () => {
  const t = await setup(['main', 'b'])
  for (const id of ['main', 'b']) await t.fund(t.savings, 20_000, id)
  // A backup taken just before a send: planned and held, but not yet marked as submitting.
  const store: OperationStore = new Map()
  const c = t.start({ store })
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  let backup: OperationStore = new Map()
  t.main.submits.push(pending)
  const set = store.set.bind(store)
  store.set = (id, op) => { set(id, op); if (op.status === 'reserving') backup = new Map(structuredClone([...store])); return store }
  await c.resume(operationId)
  expect(backup.get(operationId)?.status).toBe('reserving')

  const restored = t.start({ store: backup, paused: true })
  await expect(restored.accept(actor, 'k2', payout(t.savings, 100))).rejects.toMatchObject({ code: 'PAUSED' })
  for (let i = 0; i < 13; i++) { t.clock.now += 5 * 60_000; await restored.runDue() }
  expect((await restored.get(project, operationId)).status).toBe('reserving')
  await t.start({ store: backup }).resume(operationId)
  expect(backup.get(operationId)).toMatchObject({ status: 'failed', code: 'EXPIRED' })
  expect([t.main.sent.length, t.rails.b?.sent.length]).toEqual([1, 0])
})

test('removing a connection never finishes or strands its operations', async () => {
  for (const stage of ['reserving', 'submitting', 'posting'] as const) {
    const t = await setup(['main', 'b'])
    await t.fund(t.savings, 20_000)
    let dead = false
    const store: OperationStore = new Map()
    const set = store.set.bind(store)
    store.set = (id, op) => { if (dead) throw new Crash(); set(id, op); if (op.status === stage) dead = true; return store }
    const c = t.start({ store })
    const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
    t.main.submits.push(pending, pending)
    t.main.statuses.push(paid)
    for (let i = 0; i < 2; i++) await c.resume(operationId).catch(() => undefined)
    store.set = set
    const [main, b] = t.connections
    if (!main || !b) throw Error('setup')
    t.clock.now += 60_000
    expect(await t.start({ store, connections: [b] }).runDue()).toEqual({ ran: 1, errors: 1 })
    expect(store.get(operationId)?.status).toBe(stage)
    t.main.statuses.splice(0, 9, paid, paid)
    const back = t.start({ store })
    for (let i = 0; i < 3; i++) { t.clock.now += 60_000; await back.runDue() }
    expect((await back.get(project, operationId)).status).toBe('completed')
    expect(t.free(t.savings)).toEqual([9723, 0, 9723])
  }
})

test('a hold that another engine dispatched is not released by the slower one', async () => {
  const t = await setup()
  await t.fund(t.savings, 20_000)
  const c = t.start({ ledger: {
    ...t.ledger,
    transition: async input => {
      const hold = await t.ledger.transition(input)
      // The other engine won, and this one was refused a moment earlier.
      if (input.to === 'in-flight') throw new MomoError('INSUFFICIENT_FUNDS')
      return hold
    },
  } })
  const { operationId } = await c.accept(actor, 'k', payout(t.savings, 10_000))
  await c.resume(operationId).catch(() => undefined)
  expect(t.ledger.pool('main', 'MWK').reserved).toBeGreaterThan(0n)
})
