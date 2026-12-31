import type { Allocation, Collection, Line, Money, Payout } from '@momo/contracts'
import type { Evidence, ProviderRequest, Refusal } from '@momo/contracts/ports'
import { quoteFee } from '@momo/core/fees'
import { createLedger } from '@momo/core/ledger'
import * as fc from 'fast-check'
import { expect, test } from 'vitest'
import { malawi } from '@momo/pawapay/rates'
import { collectionFee } from '../examples/rates'

const mwk = (minor: number | bigint): Money => ({ currency: 'MWK', minor: `${BigInt(minor)}` })
const line = (walletId: string, minor: number): Line => ({ walletId, amount: mwk(minor) })
const project = { applicationId: 'tili', merchantId: 'chikondi' }
const network = 'AIRTEL_MWI'
type Ledger = ReturnType<typeof createLedger>

function setup() {
  const clock = { now: Date.parse('2027-01-01T00:00:00Z') }
  const ledger = createLedger({
    sources: [{ connectionId: 'main', provider: 'pawapay', mode: 'pooled' }, { connectionId: 'second', provider: 'pawapay', mode: 'connected', owner: project }],
    now: () => clock.now,
  })
  return { ledger, clock, expiresAt: new Date(clock.now + 60_000).toISOString() }
}
const op = (operationId: string, more = {}) => ({ ...project, operationId, planVersion: '1', connectionId: 'main', ...more })
const account = (ledger: Ledger, key: string, more = {}) => ledger.createWallet(project, { key, currency: 'MWK', type: 'account', ...more }).id

function evidence(request: ProviderRequest, more = {}): Evidence {
  return { request, observation: {
    outcome: 'paid', providerId: request.providerId, connectionId: request.connectionId,
    amount: request.amount, fee: { ...request.amount, minor: '0' }, providerReference: 'network-1', ...more,
  } }
}
function collection(id: string, amount: Money, allocation: Allocation, connectionId = 'main') {
  const command: Collection = {
    kind: 'collection', amount, allocation, phone: '+265999000000', reference: id, feeBearer: 'customer', onMismatch: 'review',
  }
  const request: ProviderRequest = { kind: 'collection', providerId: `p-${id}`, connectionId, amount, reference: id, phone: '265999000000', network }
  return { ...op(id, { connectionId }), command, evidence: evidence(request) }
}
const fund = (ledger: Ledger, id: string, lines: Line[], connectionId = 'main', who = project) => ledger.post({
  ...collection(id, mwk(lines.reduce((n, l) => n + BigInt(l.amount.minor), 0n)), { kind: 'fixed', lines }, connectionId), ...who,
})
function payout(id: string, walletId: string, minor: number, more: Partial<Payout> = {}) {
  const command: Payout = {
    kind: 'payout', walletId, amount: mwk(minor), beneficiaryId: 'member', reference: id,
    funding: { scope: 'direct' }, maxFee: mwk(0), ...more,
  }
  const request: ProviderRequest = {
    kind: 'payout', providerId: `p-${id}`, connectionId: 'main', amount: command.amount, reference: id, beneficiaryId: 'member', phone: '265999000000', network,
  }
  return { command, request }
}
const failure = (request: ProviderRequest): Refusal => ({ request, observation: { outcome: 'failed', code: 'RECIPIENT_NOT_FOUND' } })
const minors = (ledger: Ledger, id: string) => {
  const { posted, reserved, available } = ledger.balance(project, id).direct
  return [posted, reserved, available].map(m => Number(m.minor))
}

/** Replay journals from zero. Every journal must balance on its own partition. */
function rebuild(ledger: Ledger) {
  const wallets = new Map<string, bigint>()
  const partitions = new Map<string, bigint>()
  for (const journal of ledger.journals()) {
    const net = new Map<string, bigint>()
    for (const { account: a, direction, amount } of journal.entries) {
      const signed = direction === 'debit' ? BigInt(amount.minor) : -BigInt(amount.minor)
      const partition = `${a.connectionId}/${a.currency}`
      net.set(partition, (net.get(partition) ?? 0n) + signed)
      if (a.type === 'wallet') {
        const key = `${a.merchantId}/${a.walletId}/${a.connectionId}`
        wallets.set(key, (wallets.get(key) ?? 0n) - signed)
      } else partitions.set(`${a.type}/${partition}`, (partitions.get(`${a.type}/${partition}`) ?? 0n) + signed)
    }
    for (const value of net.values()) expect(value).toBe(0n)
  }
  return { wallets, partitions }
}

test('V2 the architecture fixture moves 40k and never counts an account twice', async () => {
  const { ledger, expiresAt } = setup()
  const operations = account(ledger, 'operations', { type: 'hybrid' })
  const [salaries = '', rent = '', utilities = ''] = ['salaries', 'rent', 'utilities'].map(key => account(ledger, key, { parentId: operations }))
  await fund(ledger, 'seed', [line(operations, 100_000), line(salaries, 300_000), line(rent, 150_000), line(utilities, 50_000)])
  const held = payout('salary', salaries, 200_000)
  await ledger.reserve({ ...op('salary'), command: held.command, legs: [line(salaries, 200_000)], expiresAt })
  await ledger.post({ ...op('move'), command: { kind: 'transfer', from: operations, to: salaries, amount: mwk(40_000), connectionId: 'main' } })

  expect(minors(ledger, operations)).toEqual([60_000, 0, 60_000])
  expect(minors(ledger, salaries)).toEqual([340_000, 200_000, 140_000])
  const total = { posted: mwk(600_000), reserved: mwk(200_000), available: mwk(400_000) }
  expect(ledger.balance(project, operations).consolidated).toEqual(total)
  expect(ledger.combined(project, [salaries, operations, rent, operations])).toEqual(total)
  expect(ledger.balance(project, operations).sources).toMatchObject([{ connectionId: 'main', ...total }, { connectionId: 'second', posted: mwk(0) }])
  const { wallets, partitions } = rebuild(ledger)
  expect(wallets.get(`chikondi/${salaries}/main`)).toBe(340_000n)
  expect(partitions.get('clearing/main/MWK')).toBe(600_000n)
})

test('V2 hierarchy rejects cycles, foreign parents, held moves and protected sweeps', async () => {
  const { ledger, expiresAt } = setup()
  const root = account(ledger, 'root', { type: 'container' })
  const middle = account(ledger, 'middle', { type: 'hybrid', parentId: root })
  const leaf = account(ledger, 'leaf', { parentId: middle, minimum: mwk(300) })
  const foreign = ledger.createWallet({ ...project, merchantId: 'other' }, { key: 'x', currency: 'MWK', type: 'container' }).id
  expect(() => ledger.moveWallet(project, root, middle, 1)).toThrow(expect.objectContaining({ code: 'INVALID_WALLET' }))
  expect(() => ledger.moveWallet(project, root, root, 1)).toThrow(expect.objectContaining({ code: 'INVALID_WALLET' }))
  expect(() => ledger.moveWallet(project, middle, leaf, 1)).toThrow(expect.objectContaining({ code: 'INVALID_WALLET' }))
  expect(() => ledger.moveWallet(project, leaf, foreign, 1)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  expect(() => ledger.moveWallet(project, leaf, root, 9)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  expect(() => account(ledger, 'child', { parentId: leaf })).toThrow(expect.objectContaining({ code: 'INVALID_WALLET' }))
  expect(() => account(ledger, 'zmw', { parentId: root, currency: 'ZMW' })).toThrow(expect.objectContaining({ code: 'CURRENCY_MISMATCH' }))
  expect(account(ledger, 'leaf', { parentId: middle, minimum: mwk(300) })).toBe(leaf)
  expect(() => account(ledger, 'leaf')).toThrow(expect.objectContaining({ code: 'CONFLICT' }))

  await expect(fund(ledger, 'container', [line(root, 1)])).rejects.toMatchObject({ code: 'INVALID_WALLET' })
  await fund(ledger, 'seed', [line(leaf, 1000)])
  const sweep = (id: string, minor: number) => ledger.post({ ...op(id), command: { kind: 'transfer', from: leaf, to: middle, amount: mwk(minor), connectionId: 'main' } })
  await expect(sweep('all', 1000)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  await sweep('allowed', 700)
  expect(minors(ledger, leaf)).toEqual([300, 0, 300])

  await ledger.reserve({ ...op('hold'), command: payout('hold', middle, 100).command, legs: [line(middle, 100)], expiresAt })
  expect(() => ledger.moveWallet(project, leaf, root, 1)).toThrow(expect.objectContaining({ code: 'HOLD_STATE' }))
})

test('V3 racing payouts fund at most one and recover a lost reply', async () => {
  const { ledger, expiresAt } = setup()
  const savings = account(ledger, 'savings')
  await fund(ledger, 'seed', [line(savings, 100_000)])
  const reserve = (id: string, minor: number) => ledger.reserve({ ...op(id), command: payout(id, savings, minor).command, legs: [line(savings, minor)], expiresAt })
  const results = await Promise.allSettled([reserve('a', 80_000), reserve('b', 60_000)])
  expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
  // A lost reply recovers the same hold. A changed request under the same identity conflicts.
  expect(await reserve('a', 80_000)).toEqual(results[0]?.status === 'fulfilled' && results[0].value)
  await expect(reserve('a', 70_000)).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(minors(ledger, savings)).toEqual([100_000, 80_000, 20_000])
})

test('V3 a failing leg leaves no partial hold, and expiry cannot race dispatch', async () => {
  const { ledger, clock, expiresAt } = setup()
  const root = account(ledger, 'root', { type: 'hybrid' })
  const child = account(ledger, 'child', { parentId: root })
  const outside = account(ledger, 'outside')
  await fund(ledger, 'seed', [line(root, 500), line(child, 100), line(outside, 900)])
  const wide = payout('wide', root, 700, { funding: { scope: 'subtree', order: 'parent-first' } })
  const attempt = (legs: Line[], id = 'wide') => ledger.reserve({ ...op(id), command: wide.command, legs, expiresAt })
  await expect(attempt([line(root, 500), line(child, 200)])).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  await expect(attempt([line(root, 500), line(outside, 200)])).rejects.toMatchObject({ code: 'INVALID_WALLET' })
  await expect(attempt([line(root, 500)])).rejects.toMatchObject({ code: 'INVALID_COMMAND' })
  expect(minors(ledger, root)).toEqual([500, 0, 500])

  const [late, sent] = [payout('late', root, 100), payout('sent', root, 100)]
  const holdLate = await ledger.reserve({ ...op('late'), command: late.command, legs: [line(root, 100)], expiresAt })
  const holdSent = await ledger.reserve({ ...op('sent'), command: sent.command, legs: [line(root, 100)], expiresAt })
  const send = () => ledger.transition({ ...op('sent'), holdId: holdSent.id, to: 'in-flight', request: sent.request })
  await send()
  clock.now += 60_000
  await expect(ledger.transition({ ...op('late'), holdId: holdLate.id, to: 'in-flight', request: late.request })).rejects.toMatchObject({ code: 'HOLD_STATE' })
  expect((await send()).status).toBe('in-flight')
  expect(minors(ledger, root)).toEqual([500, 100, 400])
})

test('in-flight holds release only on that attempt\'s failure and capture once', async () => {
  const { ledger, expiresAt } = setup()
  const savings = account(ledger, 'savings')
  await fund(ledger, 'seed', [line(savings, 1000)])
  const pay = payout('pay', savings, 500, { maxFee: mwk(50) })
  const reserve = (planVersion: string) => ledger.reserve({ ...op('pay', { planVersion }), command: pay.command, legs: [line(savings, 550)], expiresAt })
  const first = await reserve('1')
  const release = (refusal?: Refusal) => ledger.transition({ ...op('pay'), holdId: first.id, to: 'released', ...(refusal ? { refusal } : {}) })
  await expect(ledger.transition({ ...op('pay'), holdId: first.id, to: 'in-flight', request: { ...pay.request, amount: mwk(501) } })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await ledger.transition({ ...op('pay'), holdId: first.id, to: 'in-flight', request: pay.request })
  await expect(release()).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await expect(release(failure({ ...pay.request, providerId: 'other' }))).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await expect(reserve('2')).rejects.toMatchObject({ code: 'HOLD_STATE' })
  expect((await release(failure(pay.request))).status).toBe('released')

  const second = await reserve('2')
  const at = op('pay', { planVersion: '2' })
  const reuse = ledger.transition({ ...at, holdId: second.id, to: 'in-flight', request: pay.request })
  await expect(reuse).rejects.toMatchObject({ code: 'CONFLICT' })
  const request = { ...pay.request, providerId: 'p-pay-2' }
  const paid = { ...at, command: pay.command, holdId: second.id, evidence: evidence(request, { fee: mwk(20) }) }
  await expect(ledger.post(paid)).rejects.toMatchObject({ code: 'HOLD_STATE' })
  await ledger.transition({ ...at, holdId: second.id, to: 'in-flight', request })
  await expect(ledger.post({ ...paid, evidence: evidence(request, { fee: mwk(51) }) })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  const posted = await ledger.post(paid)
  expect(await ledger.post(paid)).toEqual(posted)
  expect(minors(ledger, savings)).toEqual([480, 0, 480])
  await expect(reserve('3')).rejects.toMatchObject({ code: 'HOLD_STATE' })

  // The provider returned the principal but kept its fee.
  const back = { ...paid, evidence: evidence(request, { outcome: 'reversed' }) }
  expect(await ledger.post(back)).toEqual(await ledger.post(back))
  expect(minors(ledger, savings)).toEqual([980, 0, 980])
  expect(ledger.journals()).toHaveLength(3)
})

test('collections split once and only on evidence for this operation', async () => {
  const { ledger } = setup()
  const [savings = '', social = '', repayments = ''] = ['savings', 'social', 'repayments'].map(key => account(ledger, key))
  const charge = collection('charge', mwk(1_500_000), { kind: 'fixed', lines: [line(savings, 1_000_000), line(social, 300_000)], remainderWalletId: repayments })
  const { request } = charge.evidence
  const wrong: Evidence[] = [
    evidence(request, { connectionId: 'second' }), evidence(request, { amount: mwk(1) }), evidence(request, { providerId: 'other' }),
    evidence({ ...request, reference: 'other' }), evidence({ ...request, connectionId: 'second' }), evidence(request, { fee: mwk(10) }),
    evidence(request, { outcome: 'pending' }), evidence({ ...request, phone: '265999000001' } as ProviderRequest),
  ]
  for (const bad of wrong) await expect(ledger.post({ ...charge, evidence: bad })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await expect(ledger.post({ ...op('charge'), command: charge.command } as never)).rejects.toMatchObject({ code: 'INVALID_COMMAND' })
  expect(ledger.journals()).toHaveLength(0)

  const first = await ledger.post(charge)
  expect(await ledger.post(charge)).toEqual(first)
  expect([savings, social, repayments].map(id => minors(ledger, id)[0])).toEqual([1_000_000, 300_000, 200_000])
  // The same provider payment cannot credit a second operation.
  await expect(ledger.post({ ...charge, operationId: 'copy' })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(ledger.post({ ...charge, command: { ...charge.command, feeBearer: 'merchant' } })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(ledger.journals()).toHaveLength(1)
})

test('a reversal follows original lines, spares holds and records a deficit', async () => {
  const { ledger, expiresAt } = setup()
  const [a = '', b = ''] = ['a', 'b'].map(key => account(ledger, key))
  const other = { ...project, merchantId: 'other' }
  const theirs = ledger.createWallet(other, { key: 'w', currency: 'MWK', type: 'account' }).id
  await fund(ledger, 'theirs', [line(theirs, 500)], 'main', other)
  await fund(ledger, 'charge', [line(a, 600), line(b, 400)])
  const out = payout('out', a, 500)
  const hold = await ledger.reserve({ ...op('out'), command: out.command, legs: [line(a, 500)], expiresAt })
  await ledger.transition({ ...op('out'), holdId: hold.id, to: 'in-flight', request: out.request })

  const charge = collection('charge', mwk(1000), { kind: 'fixed', lines: [line(a, 600), line(b, 400)] })
  const reversal = { ...charge, evidence: evidence(charge.evidence.request, { outcome: 'reversed' }) }
  const result = await ledger.post(reversal)
  expect(result.deficit).toEqual(mwk(500))
  expect(await ledger.post(reversal)).toEqual(result)
  expect([minors(ledger, a), minors(ledger, b)]).toEqual([[500, 500, 0], [0, 0, 0]])
  // The other merchant's books are untouched, but the pool cannot fund them while the payout is in flight.
  expect(ledger.balance(other, theirs).direct.posted).toEqual(mwk(500))
  const { command } = payout('t', theirs, 500)
  await expect(ledger.reserve({ ...op('t'), ...other, command, legs: [line(theirs, 500)], expiresAt })).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  expect(rebuild(ledger).partitions).toEqual(new Map([['clearing/main/MWK', 500n], ['deficit/main/MWK', 500n]]))
})

test('tenants cannot reach each other, and one operation ID cannot move money twice', async () => {
  const { ledger, expiresAt } = setup()
  const [a = '', b = ''] = ['a', 'b'].map(key => account(ledger, key))
  await fund(ledger, 'seed', [line(a, 1000)])
  const other = { ...project, merchantId: 'other' }
  expect(() => ledger.balance(other, a)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  const transfer = { kind: 'transfer', from: a, to: b, amount: mwk(100), connectionId: 'main' } as const
  await expect(ledger.post({ ...op('x'), ...other, command: transfer })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const { command, request } = payout('p', a, 100)
  const hold = await ledger.reserve({ ...op('p'), command, legs: [line(a, 100)], expiresAt })
  await expect(ledger.transition({ ...op('p'), ...other, holdId: hold.id, to: 'in-flight', request })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(ledger.post({ ...op('p'), command: transfer })).rejects.toMatchObject({ code: 'CONFLICT' })
  await ledger.post({ ...op('t'), command: transfer })
  await expect(ledger.reserve({ ...op('t'), command, legs: [line(a, 100)], expiresAt })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(ledger.post({ ...op('s', { connectionId: 'second' }), command: { ...transfer, connectionId: 'second' } })).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
})

test('statements page through direct and descendant lines without gaps', async () => {
  const { ledger } = setup()
  const root = account(ledger, 'root', { type: 'hybrid' })
  const child = account(ledger, 'child', { parentId: root })
  for (let i = 1; i <= 5; i++) await fund(ledger, `f${i}`, [line(root, i), line(child, 10 * i)])
  const seen: string[] = []
  let cursor: string | undefined = '0'
  while (cursor !== undefined) {
    const page: ReturnType<Ledger['statement']> = ledger.statement(project, root, 'subtree', cursor, 3)
    seen.push(...page.lines.map(l => l.amount.minor))
    cursor = page.next
  }
  expect(seen).toEqual(['1', '10', '2', '20', '3', '30', '4', '40', '5', '50'])
  expect(ledger.statement(project, root, 'descendants').lines.every(l => l.walletId === child)).toBe(true)
  expect(ledger.statement(project, root, 'direct').lines).toHaveLength(5)
  expect(() => ledger.statement(project, root, 'direct', '-1')).toThrow(expect.objectContaining({ code: 'INVALID_COMMAND' }))
})

test('V2 V3 random operations conserve money and agree with a journal rebuild', async () => {
  const successes = new Map<string, number>()
  const done = (kind: string) => successes.set(kind, (successes.get(kind) ?? 0) + 1)
  const wallet = fc.nat({ max: 5 })
  const step = fc.record({
    kind: fc.constantFrom('fund', 'transfer', 'allocate', 'pay', 'fail', 'drop', 'reverse', 'move'),
    from: wallet, to: wallet, minor: fc.integer({ min: 1, max: 1000 }), replay: fc.boolean(),
  })
  await fc.assert(fc.asyncProperty(fc.array(fc.option(wallet), { minLength: 6, maxLength: 6 }), fc.array(step, { maxLength: 40 }), async (parents, steps) => {
    const { ledger, clock } = setup()
    const ids: string[] = []
    parents.forEach((parent, i) => {
      ids.push(account(ledger, `w${i}`, { type: 'hybrid', ...(parent !== null && parent < i ? { parentId: ids[parent] } : {}) }))
    })
    const funded: Parameters<Ledger['post']>[0][] = []
    for (const id of ids) await fund(ledger, `seed-${id}`, [line(id, 2000)])
    for (const [i, s] of steps.entries()) {
      const id = `op${i}`
      const from = ids[s.from] ?? ''
      const to = ids[s.to] ?? ''
      const before = JSON.stringify([ledger.journals(), ids.map(w => minors(ledger, w))])
      try {
        if (s.kind === 'move') { ledger.moveWallet(project, from, to, 1); done('move'); continue }
        if (s.kind === 'pay' || s.kind === 'fail' || s.kind === 'drop') {
          const { command, request } = payout(id, from, s.minor)
          const input = { ...op(id), command, legs: [line(from, s.minor)], expiresAt: new Date(clock.now + 1000).toISOString() }
          const hold = await ledger.reserve(input)
          if (s.replay) expect(await ledger.reserve(input)).toEqual(hold)
          done(s.kind)
          if (s.kind === 'drop') continue // Left held until it expires.
          await ledger.transition({ ...op(id), holdId: hold.id, to: 'in-flight', request })
          if (s.kind === 'fail') await ledger.transition({ ...op(id), holdId: hold.id, to: 'released', refusal: failure(request) })
          else await ledger.post({ ...op(id), command, holdId: hold.id, evidence: evidence(request) })
          clock.now += 200
          continue
        }
        const lines = from === to ? [line(from, s.minor)] : [line(from, s.minor), line(to, 7)]
        let input: Parameters<Ledger['post']>[0]
        if (s.kind === 'fund') {
          input = collection(id, mwk(s.minor + (from === to ? 0 : 7)), { kind: 'fixed', lines })
          funded.push(input)
        } else if (s.kind === 'reverse') {
          const original = funded[s.from % Math.max(funded.length, 1)]
          if (!original || !('evidence' in original)) continue
          input = { ...original, evidence: evidence(original.evidence.request, { outcome: 'reversed' }) }
        } else if (s.kind === 'transfer') {
          input = { ...op(id), command: { kind: 'transfer', from, to, amount: mwk(s.minor), connectionId: 'main' } }
        } else {
          input = { ...op(id), command: { kind: 'allocate', from, amount: mwk(s.minor), connectionId: 'main', allocation: { kind: 'weighted', lines: ids.filter(w => w !== from).map(walletId => ({ walletId, weight: 1 })) } } }
        }
        const result = await ledger.post(input)
        done(s.kind)
        if (s.replay) expect(await ledger.post(input)).toEqual(result)
      } catch (error) {
        // Rejected steps must have a domain reason and leave nothing behind.
        expect(error).toMatchObject({ name: 'MomoError' })
        expect(JSON.stringify([ledger.journals(), ids.map(w => minors(ledger, w))])).toBe(before)
      }
    }
    const { wallets, partitions } = rebuild(ledger)
    for (const id of ids) {
      const [posted = 0, reserved = 0, available = 0] = minors(ledger, id)
      expect(BigInt(posted)).toBe(wallets.get(`chikondi/${id}/main`) ?? 0n)
      expect(available).toBe(posted - reserved)
      expect(available).toBeGreaterThanOrEqual(0)
    }
    const owed = [...wallets.values()].reduce((x, y) => x + y, 0n)
    expect((partitions.get('clearing/main/MWK') ?? 0n) + (partitions.get('deficit/main/MWK') ?? 0n)).toBe(owed)
    // A wallet never holds free money while it still owes.
    for (const { walletId } of ledger.deficits(project)) expect(minors(ledger, walletId)[2]).toBe(0)
    if (ids.length) expect(BigInt(ledger.combined(project, [...ids, ...ids]).posted.minor)).toBe(owed)
  }), { seed: 401, numRuns: 200 })
  // Rejections alone prove little, so require real work of every kind.
  for (const kind of ['fund', 'transfer', 'allocate', 'pay', 'fail', 'drop', 'reverse', 'move']) {
    expect(successes.get(kind) ?? 0, kind).toBeGreaterThan(20)
  }
})

const other = { ...project, merchantId: 'other' }

test('a merchant with a deficit cannot spend another merchant\'s cash', async () => {
  const { ledger, expiresAt } = setup()
  const mine = account(ledger, 'mine')
  const theirs = ledger.createWallet(other, { key: 'w', currency: 'MWK', type: 'account' }).id
  await fund(ledger, 'theirs', [line(theirs, 500)], 'main', other)
  await fund(ledger, 'charge', [line(mine, 500)])
  const first = payout('first', mine, 500)
  const hold = await ledger.reserve({ ...op('first'), command: first.command, legs: [line(mine, 500)], expiresAt })
  await ledger.transition({ ...op('first'), holdId: hold.id, to: 'in-flight', request: first.request })
  const charge = collection('charge', mwk(500), { kind: 'fixed', lines: [line(mine, 500)] })
  await ledger.post({ ...charge, evidence: evidence(charge.evidence.request, { outcome: 'reversed' }) })
  await ledger.transition({ ...op('first'), holdId: hold.id, to: 'released', refusal: failure(first.request) })

  const spend = (id: string, minor: number) => ledger.reserve({ ...op(id), command: payout(id, mine, minor).command, legs: [line(mine, minor)], expiresAt })
  await expect(spend('again', 500)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  await fund(ledger, 'fresh', [line(mine, 200)])
  await expect(spend('over', 201)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  await spend('covered', 200)
  const out = payout('out', theirs, 500)
  await expect(ledger.reserve({ ...op('out'), ...other, command: out.command, legs: [line(theirs, 500)], expiresAt })).resolves.toMatchObject({ status: 'held' })
})

test('a clock stepping back cannot revive a replaced hold', async () => {
  const { ledger, clock, expiresAt } = setup()
  const a = account(ledger, 'a')
  await fund(ledger, 'seed', [line(a, 500)])
  const { command, request } = payout('p', a, 500)
  const first = await ledger.reserve({ ...op('p'), command, legs: [line(a, 500)], expiresAt })
  clock.now += 60_000
  const second = op('p', { planVersion: '2' })
  await ledger.reserve({ ...second, command, legs: [line(a, 500)], expiresAt: new Date(clock.now + 60_000).toISOString() })
  clock.now -= 60_000
  await expect(ledger.transition({ ...op('p'), holdId: first.id, to: 'in-flight', request })).rejects.toMatchObject({ code: 'HOLD_STATE' })
  expect((await ledger.transition({ ...op('p'), holdId: first.id, to: 'released' })).status).toBe('expired')
  expect(minors(ledger, a)).toEqual([500, 500, 0])
})

test('selected wallets pay their named principal first, and reversals return it there', async () => {
  const { ledger, expiresAt } = setup()
  const [a = '', b = ''] = ['a', 'b'].map(key => account(ledger, key))
  await fund(ledger, 'seed', [line(a, 1000), line(b, 1000)])
  const { command, request } = payout('p', a, 1000, { maxFee: mwk(50), funding: { scope: 'selected', legs: [line(a, 500), line(b, 500)] } })
  const hold = await ledger.reserve({ ...op('p'), command, legs: [line(a, 550), line(b, 500)], expiresAt })
  await ledger.transition({ ...op('p'), holdId: hold.id, to: 'in-flight', request })
  // The later execute command names the reservation. That does not change the intent.
  const paid = { ...op('p'), command: { ...command, reservationId: hold.id }, holdId: hold.id, evidence: evidence(request, { fee: mwk(20) }) }
  const result = await ledger.post(paid)
  expect([minors(ledger, a)[2], minors(ledger, b)[2]]).toEqual([480, 500])
  expect(ledger.journals().find(j => j.id === result.journalId)?.fee).toEqual({ amount: mwk(20), basis: 'reported' })
  await expect(ledger.post({ ...paid, evidence: evidence(request, { outcome: 'reversed', fee: mwk(21) }) })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await ledger.post({ ...paid, evidence: evidence(request, { outcome: 'reversed' }) })
  expect([minors(ledger, a)[2], minors(ledger, b)[2]]).toEqual([980, 1000])
})

test('a reversal seen first records both effects, and an unsent attempt releases', async () => {
  const { ledger, expiresAt } = setup()
  const a = account(ledger, 'a')
  await fund(ledger, 'seed', [line(a, 500)])
  const charge = collection('charge', mwk(100), { kind: 'fixed', lines: [line(a, 100)] })
  await expect(ledger.post({ ...charge, evidence: evidence(charge.evidence.request, { outcome: 'reversed' }) })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  expect(ledger.journals()).toHaveLength(1)
  expect(await ledger.post({ ...charge, chargedFee: mwk(0), evidence: evidence(charge.evidence.request, { outcome: 'reversed' }) })).not.toHaveProperty('deficit')
  const { command, request } = payout('p', a, 500)
  const hold = await ledger.reserve({ ...op('p'), command, legs: [line(a, 500)], expiresAt })
  await ledger.transition({ ...op('p'), holdId: hold.id, to: 'in-flight', request })
  await ledger.post({ ...op('p'), command, holdId: hold.id, chargedFee: mwk(0), evidence: evidence(request, { outcome: 'reversed' }) })
  expect(minors(ledger, a)).toEqual([500, 0, 500])
  expect(ledger.journals().map(j => `${j.operationId} ${j.effect}`)).toEqual(['seed posted', 'charge posted', 'charge reversed', 'p posted', 'p reversed'])

  const unsent = payout('q', a, 500)
  const next = await ledger.reserve({ ...op('q'), command: unsent.command, legs: [line(a, 500)], expiresAt })
  await ledger.transition({ ...op('q'), holdId: next.id, to: 'in-flight', request: unsent.request })
  expect((await ledger.transition({ ...op('q'), holdId: next.id, to: 'released', notSent: true })).status).toBe('released')
})

test('a connected account is invisible and unusable to other merchants', async () => {
  const { ledger } = setup()
  const theirs = ledger.createWallet(other, { key: 'w', currency: 'MWK', type: 'account' }).id
  expect(ledger.balance(other, theirs).sources.map(s => s.connectionId)).toEqual(['main'])
  await expect(fund(ledger, 'x', [line(theirs, 1)], 'second', other)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(() => createLedger({ sources: [{ connectionId: 'c', provider: 'pawapay', mode: 'connected' }] })).toThrow()
})

test('replays return copies, and creates and statements survive a move', async () => {
  const { ledger } = setup()
  const root = account(ledger, 'root', { type: 'hybrid' })
  const [a = '', b = ''] = ['a', 'b'].map(key => account(ledger, key, { parentId: root }))
  await fund(ledger, 'one', [line(a, 1), line(b, 2), line(root, 3)])
  const page = ledger.statement(project, root, 'subtree', undefined, 2)
  ledger.moveWallet(project, a, undefined, 1)
  expect(account(ledger, 'a', { parentId: root })).toBe(a)
  expect(ledger.statement(project, root, 'subtree', page.next).lines.map(l => l.amount.minor)).toEqual(['3'])
  const charge = collection('one', mwk(6), { kind: 'fixed', lines: [line(a, 1), line(b, 2), line(root, 3)] })
  const replay = await ledger.post(charge)
  replay.journalId = 'changed'
  expect((await ledger.post(charge)).journalId).not.toBe('changed')
})

test('a hold reserved before a deficit cannot be dispatched after it', async () => {
  const { ledger, expiresAt } = setup()
  const a = account(ledger, 'a')
  await fund(ledger, 'charge', [line(a, 500)])
  const { command, request } = payout('p', a, 500)
  const hold = await ledger.reserve({ ...op('p'), command, legs: [line(a, 500)], expiresAt })
  const charge = collection('charge', mwk(500), { kind: 'fixed', lines: [line(a, 500)] })
  await ledger.post({ ...charge, evidence: evidence(charge.evidence.request, { outcome: 'reversed' }) })
  const send = () => ledger.transition({ ...op('p'), holdId: hold.id, to: 'in-flight', request })
  await expect(send()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  await fund(ledger, 'top-up', [line(a, 500)])
  expect((await send()).status).toBe('in-flight')
})

test('collection fees come from the fee wallet and never from the split', async () => {
  const { ledger, expiresAt } = setup()
  const [savings = '', social = '', fees = ''] = ['savings', 'social', 'fees'].map(key => account(ledger, key))
  await fund(ledger, 'top-up', [line(fees, 60_000)])
  const total = mwk(1_500_000)
  const make = (id: string) => {
    const charge = collection(id, total, { kind: 'fixed', lines: [line(savings, 1_000_000), line(social, 500_000)] })
    return { ...charge, command: { ...charge.command, feeBearer: 'merchant' as const }, evidence: evidence(charge.evidence.request, { fee: undefined }) }
  }
  const estimatedFee = quoteFee(malawi, { network, kind: 'collection', amount: total })
  expect(estimatedFee).toEqual(collectionFee())
  const charge = make('charge')
  await expect(ledger.post(charge)).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await expect(ledger.post({ ...charge, estimatedFee })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await expect(ledger.post({ ...charge, estimatedFee, feeWalletId: 'missing' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const input = { ...charge, estimatedFee, feeWalletId: fees }
  const posted = await ledger.post(input)
  expect(await ledger.post(input)).toEqual(posted)
  expect([savings, social, fees].map(id => minors(ledger, id)[0])).toEqual([1_000_000, 500_000, 10_050])
  expect(rebuild(ledger).partitions.get('clearing/main/MWK')).toBe(1_510_050n)
  expect(ledger.journals().at(-1)?.fee).toEqual({ amount: mwk(49_950), basis: 'estimated' })

  // The second fee exceeds the fee wallet. Members are still credited and the gap is a deficit.
  const short = { ...make('short'), estimatedFee, feeWalletId: fees }
  expect((await ledger.post(short)).deficit).toEqual(mwk(39_900))
  expect([savings, fees].map(id => minors(ledger, id)[0])).toEqual([2_000_000, 0])
  const all = payout('all', savings, 2_000_000)
  const small = ledger.reserve({ ...op('all'), command: all.command, legs: [line(savings, 2_000_000)], expiresAt })
  await expect(small).resolves.toMatchObject({ status: 'held' })

  await expect(ledger.post({ ...input, evidence: evidence(charge.evidence.request, { outcome: 'reversed', fee: mwk(49_951) }) })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await ledger.post({ ...input, evidence: evidence(charge.evidence.request, { outcome: 'reversed', fee: mwk(100) }) })
  // The returned fee repays part of the shortfall straight away.
  expect(minors(ledger, fees)[0]).toBe(0)
  // Savings also owes the reversed MWK 10,000, because all of it was held for a payout.
  expect(ledger.deficits(project)).toEqual([
    { walletId: savings, connectionId: 'main', amount: mwk(1_000_000) }, { walletId: fees, connectionId: 'main', amount: mwk(39_800) },
  ])
  rebuild(ledger)
})

test('payout fees may be estimated but not omitted', async () => {
  const { ledger, expiresAt } = setup()
  const a = account(ledger, 'a')
  await fund(ledger, 'seed', [line(a, 20_000)])
  const fee = quoteFee(malawi, { network, kind: 'payout', amount: mwk(10_000) })
  expect(fee).toEqual(mwk(277))
  const { command, request } = payout('p', a, 10_000, { maxFee: fee })
  const hold = await ledger.reserve({ ...op('p'), command, legs: [line(a, 10_277)], expiresAt })
  await ledger.transition({ ...op('p'), holdId: hold.id, to: 'in-flight', request })
  const paid = { ...op('p'), command, holdId: hold.id, evidence: evidence(request, { fee: undefined }) }
  await expect(ledger.post(paid)).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await ledger.post({ ...paid, estimatedFee: fee })
  expect(minors(ledger, a)).toEqual([9723, 0, 9723])
})

test('a rate card never guesses', () => {
  expect(() => quoteFee(malawi, { network, kind: 'refund', amount: mwk(1) })).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  const [first] = malawi.rates
  const twice = { version: '1', rates: first ? [first, first] : [] }
  expect(() => quoteFee(twice, { network, kind: 'collection', amount: mwk(1) })).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  const fixed = { version: '1', rates: [{ network, kind: 'collection' as const, partsPerMillion: 10_000, fixed: mwk(30) }] }
  expect(quoteFee(fixed, { network, kind: 'collection', amount: mwk(101) })).toEqual(mwk(32))
})

test('a reversal seen first keeps the fee the provider did not return', async () => {
  const { ledger } = setup()
  const [a = '', fees = ''] = ['a', 'fees'].map(key => account(ledger, key))
  await fund(ledger, 'top-up', [line(fees, 100)])
  const base = collection('charge', mwk(1000), { kind: 'fixed', lines: [line(a, 1000)] })
  const reversal = {
    ...base, command: { ...base.command, feeBearer: 'merchant' as const }, feeWalletId: fees,
    evidence: evidence(base.evidence.request, { outcome: 'reversed', fee: mwk(3) }),
  }
  await expect(ledger.post({ ...reversal, chargedFee: mwk(2) })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  expect(ledger.journals()).toHaveLength(1)
  await ledger.post({ ...reversal, chargedFee: mwk(33) })
  expect([a, fees].map(id => minors(ledger, id)[0])).toEqual([0, 70])
  expect(rebuild(ledger).partitions.get('clearing/main/MWK')).toBe(70n)
})

test('a fee wallet that also receives the collection pays from that credit', async () => {
  const { ledger } = setup()
  const a = account(ledger, 'a')
  const base = collection('charge', mwk(1000), { kind: 'fixed', lines: [line(a, 1000)] })
  const result = await ledger.post({ ...base, command: { ...base.command, feeBearer: 'merchant' }, feeWalletId: a, evidence: evidence(base.evidence.request, { fee: mwk(33) }) })
  expect(result).not.toHaveProperty('deficit')
  expect(minors(ledger, a)).toEqual([967, 0, 967])
})

test('each wallet repays its own deficit from new money, once, and spending resumes', async () => {
  const { ledger, expiresAt } = setup()
  const [a = '', b = ''] = ['a', 'b'].map(key => account(ledger, key))
  await fund(ledger, 'charge', [line(a, 500)])
  await fund(ledger, 'other', [line(b, 50)])
  const { command, request } = payout('p', a, 500)
  const hold = await ledger.reserve({ ...op('p'), command, legs: [line(a, 500)], expiresAt })
  await ledger.transition({ ...op('p'), holdId: hold.id, to: 'in-flight', request })
  await ledger.post({ ...op('p'), command, holdId: hold.id, evidence: evidence(request) })
  const charge = collection('charge', mwk(500), { kind: 'fixed', lines: [line(a, 500)] })
  await ledger.post({ ...charge, evidence: evidence(charge.evidence.request, { outcome: 'reversed' }) })
  const owed = () => ledger.deficits(project).map(d => [d.walletId, d.amount.minor])
  expect(owed()).toEqual([[a, '500']])
  // Money for another wallet is not taken.
  await fund(ledger, 'more', [line(b, 100)])
  expect([owed(), minors(ledger, b)[0]]).toEqual([[[a, '500']], 150])

  await fund(ledger, 'part', [line(a, 200)])
  expect([owed(), minors(ledger, a)[0]]).toEqual([[[a, '300']], 0])
  await fund(ledger, 'part', [line(a, 200)])
  expect(owed()).toEqual([[a, '300']])
  const transfer = { kind: 'transfer', from: b, to: a, amount: mwk(100), connectionId: 'main' } as const
  await ledger.post({ ...op('t'), command: transfer })
  expect(owed()).toEqual([[a, '200']])
  await fund(ledger, 'rest', [line(a, 260)])
  expect([owed(), minors(ledger, a)]).toEqual([[], [60, 0, 60]])
  expect(ledger.journals().filter(j => j.effect === 'recovered').map(j => j.operationId)).toEqual(['part', 't', 'rest'])
  expect(rebuild(ledger).partitions).toEqual(new Map([['clearing/main/MWK', 110n], ['deficit/main/MWK', 0n]]))
  const next = payout('next', a, 60)
  await expect(ledger.reserve({ ...op('next'), command: next.command, legs: [line(a, 60)], expiresAt })).resolves.toMatchObject({ status: 'held' })
})

test('another merchant\'s reversal cannot let a waiting payout overdraw the pool', async () => {
  const { ledger, expiresAt } = setup()
  const a = account(ledger, 'a')
  const b = ledger.createWallet(other, { key: 'b', currency: 'MWK', type: 'account' }).id
  await fund(ledger, 'charge', [line(a, 500)])
  await fund(ledger, 'theirs', [line(b, 500)], 'main', other)
  const out = payout('out', a, 500)
  const sent = await ledger.reserve({ ...op('out'), command: out.command, legs: [line(a, 500)], expiresAt })
  await ledger.transition({ ...op('out'), holdId: sent.id, to: 'in-flight', request: out.request })
  await ledger.post({ ...op('out'), command: out.command, holdId: sent.id, evidence: evidence(out.request) })
  const wait = payout('wait', b, 500)
  const hold = await ledger.reserve({ ...op('wait'), ...other, command: wait.command, legs: [line(b, 500)], expiresAt })
  const charge = collection('charge', mwk(500), { kind: 'fixed', lines: [line(a, 500)] })
  await ledger.post({ ...charge, evidence: evidence(charge.evidence.request, { outcome: 'reversed' }) })
  await expect(ledger.transition({ ...op('wait'), ...other, holdId: hold.id, to: 'in-flight', request: wait.request })).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
})

test('each remaining guard rejects on its own', async () => {
  const { ledger, expiresAt } = setup()
  const root = account(ledger, 'root', { type: 'container' })
  const [a = '', b = ''] = ['a', 'b'].map(key => account(ledger, key))
  await fund(ledger, 'seed', [line(a, 1000), line(b, 1000)])
  const { command, request } = payout('p', a, 100)
  const base = { ...op('p'), command, legs: [line(a, 100)], expiresAt }
  await expect(ledger.reserve({ ...base, expiresAt: '2026-01-01T00:00:00Z' })).rejects.toMatchObject({ code: 'INVALID_COMMAND' })
  await expect(ledger.reserve({ ...base, command: { ...command, funding: { scope: 'direct', allowedConnectionIds: ['second'] } } })).rejects.toMatchObject({ code: 'INVALID_COMMAND' })
  await expect(ledger.reserve({ ...base, legs: [{ walletId: a, amount: { currency: 'ZMW', minor: '100' } }] })).rejects.toMatchObject({ code: 'CURRENCY_MISMATCH' })
  const selected = { ...command, funding: { scope: 'selected' as const, legs: [line(a, 60), line(b, 40)] } }
  await expect(ledger.reserve({ ...base, command: selected, legs: [line(a, 50), line(b, 50)] })).rejects.toMatchObject({ code: 'INVALID_COMMAND' })

  const hold = await ledger.reserve(base)
  const at = { ...op('p'), holdId: hold.id }
  await expect(ledger.transition({ ...at, to: 'in-flight', request: { ...request, amount: undefined } as never })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await ledger.transition({ ...at, to: 'in-flight', request })
  await expect(ledger.transition({ ...at, to: 'in-flight', request: { ...request, providerId: 'second-send' } })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(ledger.transition({ ...at, to: 'released', refusal: { observation: { outcome: 'failed', code: 'X' } } as never })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  const posting = { ...at, command, evidence: evidence(request) }
  await expect(ledger.post({ ...posting, evidence: evidence({ ...request, providerId: 'other' }) })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await expect(ledger.post({ ...posting, command: { ...command, maxFee: mwk(1) } })).rejects.toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  await ledger.post(posting)
  const back = evidence(request, { outcome: 'reversed' })
  await expect(ledger.post({ ...posting, command: { ...command, maxFee: mwk(1) }, evidence: back })).rejects.toMatchObject({ code: 'CONFLICT' })

  const transfer = { kind: 'transfer', from: a, to: b, amount: mwk(1), connectionId: 'second' } as const
  await expect(ledger.post({ ...op('t'), command: transfer })).rejects.toMatchObject({ code: 'INVALID_COMMAND' })
  expect(() => account(ledger, 'bad', { currency: 'USD' })).toThrow(expect.objectContaining({ code: 'INVALID_WALLET' }))
  expect(() => account(ledger, 'bad', { minimum: { currency: 'ZMW', minor: '1' } })).toThrow(expect.objectContaining({ code: 'CURRENCY_MISMATCH' }))
  expect(() => ledger.moveWallet(project, a, b, 1)).toThrow(expect.objectContaining({ code: 'INVALID_WALLET' }))
  expect(ledger.moveWallet(project, a, root, 1)).toMatchObject({ parentId: root, hierarchyVersion: 2 })
  expect(ledger.balance(project, root).descendants.posted).toEqual(mwk(900))
  expect(() => ledger.moveWallet(project, a, undefined, 1)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
})

test('a late paid result with the same fee replays after a reversal seen first', async () => {
  const { ledger, expiresAt } = setup()
  const a = account(ledger, 'a')
  await fund(ledger, 'seed', [line(a, 1000)])
  const { command, request } = payout('p', a, 500, { maxFee: mwk(5) })
  const hold = await ledger.reserve({ ...op('p'), command, legs: [line(a, 505)], expiresAt })
  await ledger.transition({ ...op('p'), holdId: hold.id, to: 'in-flight', request })
  const input = { ...op('p'), command, holdId: hold.id }
  await ledger.post({ ...input, chargedFee: mwk(3), evidence: evidence(request, { outcome: 'reversed' }) })
  const posted = ledger.journals().find(j => j.operationId === 'p' && j.effect === 'posted')
  expect(await ledger.post({ ...input, evidence: evidence(request, { fee: mwk(3) }) })).toEqual({ journalId: posted?.id })
  await expect(ledger.post({ ...input, evidence: evidence(request, { fee: mwk(4) }) })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(minors(ledger, a)).toEqual([997, 0, 997])
})

test('spending limits count every payout that may have gone out, by local day, week and month', async () => {
  const { ledger, clock } = setup()
  const [a, b] = [account(ledger, 'a'), account(ledger, 'b')]
  await fund(ledger, 'in', [line(a, 100_000)])
  const pay = async (id: string, minor: number, walletId = a) => {
    const { command, request } = payout(id, walletId, minor)
    const hold = await ledger.reserve({ ...op(id), command, legs: [line(walletId, minor)], expiresAt: new Date(clock.now + 60_000).toISOString() })
    return { hold, command, request, go: () => ledger.transition({ ...op(id), holdId: hold.id, to: 'in-flight', request }) }
  }
  const over = (work: Promise<unknown>) => expect(work).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
  expect(() => ledger.limits(project)).toThrow('not found')

  // Wednesday 2027-06-30, 23:30 in Blantyre.
  clock.now = Date.parse('2027-06-30T21:30:00Z')
  const base = { currency: 'MWK', timezone: 'Africa/Blantyre' }
  const first = ledger.setLimits(project, { ...base, perPayout: '600', daily: '1000', weekly: '1500', monthly: '1800' }, 0, 'key:1')
  expect(first.version).toBe(1)
  expect(ledger.limits(project).used).toEqual({ daily: '0', weekly: '0', monthly: '0' })

  await over(pay('big', 601))
  const one = await pay('one', 600)
  await one.go()
  await ledger.post({ ...op('one'), command: one.command, evidence: evidence(one.request), holdId: one.hold.id })
  // A repeat of the same reservation is not a second payout.
  expect((await ledger.reserve({ ...op('one'), command: one.command, legs: [line(a, 600)], expiresAt: one.hold.expiresAt })).id).toBe(one.hold.id)
  await over(pay('two', 401))
  // Moving money to another wallet does not help.
  await ledger.post({ ...op('move'), command: { kind: 'transfer', from: a, to: b, amount: mwk(5000), connectionId: 'main' } })
  await over(pay('other-wallet', 401, b))

  // Proven failure gives the room back. An unknown outcome and an abandoned payment do not.
  const failed = await pay('failed', 400)
  await failed.go()
  await over(pay('blocked', 1))
  await ledger.transition({ ...op('failed'), holdId: failed.hold.id, to: 'released', refusal: failure(failed.request) })
  const lost = await pay('lost', 400)
  await lost.go()
  await ledger.transition({ ...op('lost'), holdId: lost.hold.id, to: 'released', abandoned: true })
  await over(pay('after-lost', 1))
  expect(ledger.limits(project).used).toEqual({ daily: '1000', weekly: '1000', monthly: '1000' })

  // Midnight in Blantyre is 22:00 UTC. The day and month start again, the week does not.
  clock.now = Date.parse('2027-06-30T22:00:00Z')
  expect(ledger.limits(project).used).toEqual({ daily: '0', weekly: '1000', monthly: '0' })
  await over(pay('week', 501))
  await pay('expires', 500)
  clock.now += 60_000
  expect(ledger.limits(project).used.weekly).toBe('1000')
  await (await pay('week-ok', 500)).go()
  clock.now = Date.parse('2027-07-04T22:00:00Z') // Monday
  expect(ledger.limits(project).used).toEqual({ daily: '0', weekly: '0', monthly: '500' })
  await (await pay('month-1', 600)).go()
  await over(pay('month-2', 401))
  clock.now += 86_400_000
  await pay('month-3', 600)
  await over(pay('month-4', 101))
})

test('limits are versioned, checked and fail closed', async () => {
  const { ledger, expiresAt } = setup()
  const a = account(ledger, 'a')
  await fund(ledger, 'in', [line(a, 1000)])
  const base = { currency: 'MWK', timezone: 'Africa/Blantyre' }
  for (const bad of [{ ...base, timezone: 'Mars/Base' }, { ...base, daily: '-1' }, { ...base, daily: '1.5' }, { ...base, dialy: '5' }, { ...base, currency: 'XXX' }]) {
    expect(() => ledger.setLimits(project, bad as never, 0, 'x'), JSON.stringify(bad)).toThrow('Invalid command')
  }
  ledger.setLimits(project, { ...base, daily: '5' }, 0, 'x')
  expect(ledger.setLimits(project, { ...base, daily: '5' }, 0, 'x').version).toBe(1)
  expect(() => ledger.setLimits(project, { ...base, daily: '500' }, 0, 'x')).toThrow('already used')
  expect(() => ledger.setLimits(project, { ...base, daily: '5' }, 0, 'y')).toThrow('already used')
  expect(() => ledger.limits({ ...project, merchantId: 'mphatso' })).toThrow('not found')

  const attempt = (id: string) => ledger.reserve({ ...op(id), command: payout(id, a, 1).command, legs: [line(a, 1)], expiresAt })
  ledger.setLimits(project, { ...base, perPayout: '0' }, 1, 'x') // Stops payouts.
  await expect(attempt('p')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
  ledger.setLimits(project, { currency: 'ZMW', timezone: 'UTC' }, 2, 'x')
  await expect(attempt('p')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
  ledger.setLimits(project, base, 3, 'x')
  await attempt('p')
  // The approval is checked again here, in case the threshold dropped after the payout was accepted.
  ledger.setLimits(project, { ...base, approvalAbove: '0', daily: '2' }, 4, 'x')
  await expect(attempt('q')).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
  const approved = (id: string) => ledger.reserve({ ...op(id), command: payout(id, a, 1).command, legs: [line(a, 1)], expiresAt, approved: true })
  await approved('q')
  await expect(approved('r')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' }) // An approval does not lift the other limits.
})
