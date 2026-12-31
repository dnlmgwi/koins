import { generateKeyPairSync } from 'node:crypto'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { copyDatabase, database, type Engine, type EngineOptions, type Rail, startEngine, startRail } from './workerd/harness'

// Every test runs the pinned workerd build against a real PostgreSQL server. Clocks run 300 times faster unless stated.
const project = { applicationId: 'tili', merchantId: 'chikondi' }
const other = { applicationId: 'tili', merchantId: 'mphatso' }
const service = (owner: typeof project) => ({ ...owner, principalId: 'tili-server', kind: 'service' })
const mwk = (minor: number) => ({ currency: 'MWK', minor: `${minor}` })
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms))
const collection = (walletId: string, minor: number, more = {}) => ({
  kind: 'collection', amount: mwk(minor), phone: '265999000000', reference: 'charge', feeBearer: 'customer', onMismatch: 'review',
  allocation: { kind: 'fixed', lines: [{ walletId, amount: mwk(minor) }] }, ...more,
})
const payout = (walletId: string, minor: number, more = {}) => ({
  kind: 'payout', walletId, amount: mwk(minor), maxFee: mwk(Math.ceil(minor / 20)), beneficiaryId: 'member', reference: 'loan', funding: { scope: 'direct' }, ...more,
})
/** What pawaPay deducts from a payout, rounded up as the rate card does. */
const fee = (minor: number) => Math.ceil(minor * 27_625 / 1_000_000)

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 12_000): Promise<T> {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try {
      const value = await read()
      if (done(value)) return value
      last = value
    } catch (error) { last = error }
    await sleep(15)
  }
  throw Error(`Timed out at ${last instanceof Error ? last.message : JSON.stringify(last)}`)
}
/** Retry like a client whose connection dropped. */
const retry = (engine: Engine, fn: string, ...args: unknown[]) => until(() => engine.call(fn, ...args), () => true)
const status = (engine: Engine, id: string, wanted: string, owner = project, ms?: number) =>
  until(() => engine.call('get', owner, id), op => op.status === wanted, ms).catch(async error => {
    throw Error(`Waiting for ${wanted}. ${error.message} ${JSON.stringify(await engine.call('inspect', id).catch(String))}`)
  })

const cleanups: (() => unknown)[] = []
afterAll(async () => { for (const cleanup of cleanups) await cleanup(); await (await database()).destroy() })
async function boot(options: EngineOptions = {}, from?: { database: string; base: number }) {
  const rail = await startRail()
  const engine = await startEngine(rail, options, from)
  cleanups.push(() => engine.destroy(), () => rail.close())
  return { rail, engine }
}
async function fund(engine: Engine, walletId: string, minor: number, connectionId = 'main', owner = project) {
  const { operationId } = await engine.call('accept', service(owner), `fund-${walletId}-${connectionId}`, collection(walletId, minor, { allowedConnectionIds: [connectionId] }))
  await status(engine, operationId, 'completed', owner)
}
/** Money the provider really moved must equal the ledger, with one journal per effect and nothing left open. */
async function reconcile(engine: Engine, rail: Rail, connections = ['main']) {
  const { journals, balances, open } = await engine.dump()
  for (const connectionId of connections) {
    let truth = 0
    for (const p of rail.payments.values()) {
      if (p.executed && p.connectionId === connectionId) truth += p.path === '/v2/deposits' ? p.amount : -(p.amount + fee(p.amount))
    }
    expect(Number(balances[JSON.stringify(['clearing', connectionId, 'MWK'])] ?? 0)).toBe(truth)
  }
  const effects = journals.map((j: { operationId: string; effect: string }) => `${j.operationId} ${j.effect}`)
  expect(new Set(effects).size).toBe(effects.length)
  // Balances must be rebuildable from journals alone.
  const rebuilt = new Map<string, bigint>()
  for (const { entries } of journals) {
    for (const { account: a, direction, amount } of entries) {
      const key = JSON.stringify([a.type, a.connectionId, a.currency, ...(a.type === 'clearing' ? [] : [a.applicationId, a.merchantId, a.walletId])])
      const sign = (direction === 'debit') === (a.type !== 'wallet') ? 1n : -1n
      rebuilt.set(key, (rebuilt.get(key) ?? 0n) + sign * BigInt(amount.minor))
    }
  }
  expect(Object.fromEntries([...rebuilt].map(([key, value]) => [key, `${value}`]))).toEqual(balances)
  expect(open).toBe(0)
}

let template: { database: string; base: number; walletId: string }
beforeAll(async () => {
  const { rail, engine } = await boot()
  const { id: walletId } = await engine.call('createWallet', project, { key: 'savings', currency: 'MWK', type: 'hybrid' })
  await fund(engine, walletId, 10_000_000)
  await engine.stop()
  template = { database: engine.database, base: engine.base, walletId }
  rail.close()
}, 60_000)
/** A fresh copy of a deployment holding MWK 100,000, whose rail starts with that deposit. */
async function funded(options: EngineOptions = {}) {
  const started = await boot(options, { database: await copyDatabase(template.database), base: template.base })
  started.rail.payments.set('seed', { connectionId: 'main', path: '/v2/deposits', amount: 10_000_000, executed: true, posts: 1, body: {} })
  return { ...started, walletId: template.walletId }
}

test.concurrent.each(['payout', 'collection'] as const)('V10: a %s survives an object reset before and after every durable write', async kind => {
  let unsent = 0
  /** Returns false when the operation finished before write number crashAt. */
  const run = async (crashAt: number) => {
    // workerd waits two real seconds before retrying an alarm, so 300 times would look like a long outage.
    const { rail, engine, walletId } = await funded({ crashAt, speed: 60 })
    const command = kind === 'payout' ? payout(walletId, 4_000_000) : collection(walletId, 4_000_000)
    const { operationId } = await retry(engine, 'accept', service(project), 'k', command)
    const end = await until(() => engine.call('get', project, operationId), op => op.status === 'completed' || (op.status === 'unknown' && rail.payments.size === 1))
    const reached = await engine.call('writes') >= crashAt
    // The object that was reset must have started again. Otherwise nothing was tested.
    if (reached) await until(async () => { await engine.call('get', project, operationId); return engine.call('recovered') }, recovered => recovered)
    if (end.status === 'unknown') {
      // Reset between saving and sending. Momo cannot know that nothing left, so after a day a person decides.
      unsent++
      await engine.restart({ crashAt: 0, speed: 30_000 })
      await engine.call('resume', operationId)
      await status(engine, operationId, 'review')
      expect(await engine.call('resolve', project, operationId, { action: 'retry', principalId: 'treasurer', reason: 'not on the dashboard' })).toEqual({ applied: true })
      await status(engine, operationId, 'completed')
    }
    expect(rail.payments.size).toBe(2)
    expect([...rail.payments.values()].at(-1)?.posts).toBe(1)
    await reconcile(engine, rail)
    await engine.stop()
    return reached
  }
  // The number of writes varies with polling, so go on until a whole run needs no reset.
  let point = 0
  let finished = false
  await Promise.all(Array.from({ length: 10 }, async () => {
    while (!finished) if (!await run(++point)) finished = true
  }))
  expect(point).toBeGreaterThan(kind === 'payout' ? 40 : 30)
  // Only the points around the save before the send may end this way.
  expect(unsent).toBeGreaterThan(0)
  expect(unsent).toBeLessThan(5)
}, 110_000)

test.concurrent.each([
  ['before the payment is recorded', 'lost'], ['after the payment is recorded', 'drop'],
] as const)('V4 and V10: SIGKILL during a send, %s', async (_, fault) => {
  const { rail, engine, walletId } = await funded()
  let kills = 0
  rail.onPost = async ({ repeat }) => {
    if (repeat || kills++) return 'ok'
    engine.kill()
    return fault
  }
  const { operationId } = await retry(engine, 'accept', service(project), 'k', payout(walletId, 4_000_000)).catch(() => ({ operationId: '' }))
  await until(async () => kills, count => count > 0)
  await engine.restart()
  // The client may never have seen a reply, so it repeats its request.
  const again = await retry(engine, 'accept', service(project), 'k', payout(walletId, 4_000_000))
  if (operationId) expect(again.operationId).toBe(operationId)
  if (fault === 'lost') {
    await status(engine, again.operationId, 'unknown')
    expect((await engine.call('balance', project, walletId)).direct.reserved.minor).toBe('4200000')
    await engine.restart({ speed: 30_000 }) // Past 24 hours.
    await engine.call('resume', again.operationId)
    await status(engine, again.operationId, 'review')
    expect(await engine.call('resolve', project, again.operationId, { action: 'retry', principalId: 'treasurer', reason: 'not on the dashboard' })).toEqual({ applied: true })
  }
  await status(engine, again.operationId, 'completed')
  expect([...rail.payments.values()].map(p => p.posts)).toEqual([1, 1])
  await reconcile(engine, rail)
}, 30_000)

test.concurrent('V4: alarms finish a payment after SIGKILL with no client left', async () => {
  const { rail, engine, walletId } = await funded()
  let asked = 0
  rail.onStatus = async () => {
    if (asked++ === 0) engine.kill()
    return asked > 1
  }
  const { operationId } = await engine.call('accept', service(project), 'k', payout(walletId, 4_000_000))
  await until(async () => asked, count => count > 0)
  await engine.restart()
  await until(async () => asked, count => count > 1) // Nothing has called the engine since the restart.
  await status(engine, operationId, 'completed')
  await reconcile(engine, rail)
}, 30_000)

test.concurrent('V3: racing payouts share one balance, and only one is funded', async () => {
  const { rail, engine, walletId } = await funded()
  const accepted = await Promise.all([8_000_000, 6_000_000].map((minor, i) => engine.call('accept', service(project), `race-${i}`, payout(walletId, minor))))
  const ends = await Promise.all(accepted.map(({ operationId }) => until(() => engine.call('get', project, operationId), op => ['completed', 'failed'].includes(op.status))))
  expect(ends.map(op => op.status).sort()).toEqual(['completed', 'failed'])
  expect(ends.find(op => op.status === 'failed')?.code).toBe('INSUFFICIENT_FUNDS')
  expect(rail.payments.size).toBe(2)
  await reconcile(engine, rail)
}, 30_000)

test.concurrent('V5: one source must cover a payout, and fallback stays inside its permission', async () => {
  const connections = ['a', 'b', 'c']
  const { rail, engine } = await boot({ connections })
  const { id } = await engine.call('createWallet', project, { key: 'savings', currency: 'MWK', type: 'hybrid' })
  for (const [i, minor] of [40_000_000, 30_000_000, 20_000_000].entries()) await fund(engine, id, minor, connections[i])
  const end = async (key: string, command: unknown) => {
    const { operationId } = await engine.call('accept', service(project), key, command)
    return until(() => engine.call('get', project, operationId), op => ['completed', 'failed'].includes(op.status))
  }
  expect(await end('big', payout(id, 65_000_000))).toMatchObject({ status: 'failed', code: 'INSUFFICIENT_FUNDS' })
  expect(rail.payments.size).toBe(3)
  let posts = 0
  rail.onPost = async () => posts++ ? 'ok' : 'refuse'
  expect(await end('moves', payout(id, 10_000_000))).toMatchObject({ status: 'completed', connectionId: 'b' })
  posts = 0
  expect(await end('stays', payout(id, 10_000_000, { funding: { scope: 'direct', allowedConnectionIds: ['a'] } }))).toMatchObject({ status: 'failed', code: 'PROVIDER_TEMPORARILY_UNAVAILABLE' })
  expect(posts).toBe(1)
  await reconcile(engine, rail, connections)
}, 30_000)

test.concurrent('repair wakes a payment that lost its alarm', async () => {
  const { rail, engine, walletId } = await funded()
  rail.onStatus = async () => false
  const { operationId } = await engine.call('accept', service(project), 'k', payout(walletId, 4_000_000))
  await status(engine, operationId, 'unknown')
  // Lose the alarm at a moment when no step is about to set it again.
  await until(async () => { await engine.call('loseAlarm', operationId); const before = await engine.call('writes'); await sleep(60); return await engine.call('writes') === before }, quiet => quiet)
  rail.onStatus = async () => true
  await status(engine, operationId, 'completed', project, 20_000)
  await until(() => engine.dump(), dump => dump.due === 0, 20_000)

  // With both alarms gone, only the outside timer is left.
  rail.onStatus = async () => false
  const second = await engine.call('accept', service(project), 'k2', payout(walletId, 1_000_000))
  await status(engine, second.operationId, 'unknown')
  rail.onStatus = async () => true
  await engine.call('loseLedgerAlarm')
  await engine.call('loseAlarm', second.operationId)
  await until(async () => { await engine.call('repair'); return engine.call('get', project, second.operationId) }, op => op.status === 'completed', 20_000)
  await reconcile(engine, rail)
}, 50_000)

test.concurrent('a signed callback finds its operation at once, and a forged one does nothing', async () => {
  // Real speed, so the next poll is five seconds away.
  const { rail, engine } = await boot({ speed: 1 })
  const { id } = await engine.call('createWallet', project, { key: 'savings', currency: 'MWK', type: 'hybrid' })
  const { operationId } = await engine.call('accept', service(project), 'k', collection(id, 50_000))
  await status(engine, operationId, 'processing')
  const [providerId = ''] = rail.payments.keys()
  await expect(engine.call('notify', ...rail.callback(providerId, generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey))).rejects.toThrow('INVALID_NOTIFICATION')
  expect((await engine.call('get', project, operationId)).status).toBe('processing')
  const results = await Promise.all([1, 2].map(() => engine.call('notify', ...rail.callback(providerId))))
  expect(results).toEqual([{ matched: true }, { matched: true }])
  expect((await engine.call('get', project, operationId)).status).toBe('completed')
  expect(await engine.call('notify', ...rail.callback(crypto.randomUUID()))).toEqual({ matched: false })
  await reconcile(engine, rail)
}, 30_000)

test.concurrent('restoring an older backup and replaying the client pays nobody twice', async () => {
  const { rail, engine, walletId } = await funded()
  await engine.stop()
  const backup = await copyDatabase(engine.database)
  await engine.restart()
  const { operationId } = await engine.call('accept', service(project), 'k', payout(walletId, 4_000_000))
  await status(engine, operationId, 'completed')
  await engine.stop()

  const restored = await startEngine(rail, {}, { database: backup, base: template.base })
  cleanups.push(() => restored.destroy())
  await expect(restored.call('get', project, operationId)).rejects.toThrow('NOT_FOUND')
  expect((await restored.call('accept', service(project), 'k', payout(walletId, 4_000_000))).operationId).toBe(operationId)
  await status(restored, operationId, 'completed')
  expect([...rail.payments.values()].map(p => p.posts)).toEqual([1, 2]) // Sent again under the same ID, and ignored.
  await reconcile(restored, rail)
}, 30_000)

test.concurrent('a restored backup sends nothing while paused, even when it would choose another source', async () => {
  const connections = ['a', 'b']
  const { rail, engine } = await boot({ connections })
  const { id } = await engine.call('createWallet', project, { key: 'savings', currency: 'MWK', type: 'hybrid' })
  await fund(engine, id, 10_000_000, 'b')
  await engine.stop()
  const backup = await copyDatabase(engine.database)
  await engine.restart()
  await fund(engine, id, 10_000_000, 'a')
  const command = payout(id, 4_000_000)
  const { operationId } = await engine.call('accept', service(project), 'k', command)
  expect(await status(engine, operationId, 'completed')).toMatchObject({ connectionId: 'a' })
  await engine.stop()

  // The backup has money only on b, so replaying there would be a second payment under another ID.
  const restored = await startEngine(rail, { connections, paused: true }, { database: backup, base: engine.base })
  cleanups.push(() => restored.destroy())
  await expect(restored.call('accept', service(project), 'k', command)).rejects.toThrow('PAUSED')
  await expect(restored.call('balance', project, 'missing')).rejects.toThrow('NOT_FOUND')
  expect(rail.payments.size).toBe(3)
}, 30_000)

test.concurrent('pausing keeps checking payments already sent', async () => {
  const { rail, engine, walletId } = await funded()
  rail.onStatus = async () => false
  const { operationId } = await engine.call('accept', service(project), 'k', payout(walletId, 4_000_000))
  await status(engine, operationId, 'unknown')
  await engine.restart({ paused: true })
  rail.onStatus = async () => true
  await engine.call('recheck', project, operationId)
  await status(engine, operationId, 'completed')
  await expect(engine.call('recheck', other, operationId)).rejects.toThrow('NOT_FOUND')
  await reconcile(engine, rail)
}, 30_000)

test.concurrent('a ledger write that fails halfway leaves nothing behind', async () => {
  const { rail, engine, walletId } = await funded()
  const before = await engine.dump()
  // The effect is written after the journal and balances.
  await engine.query('CREATE TRIGGER broken BEFORE INSERT ON effects EXECUTE FUNCTION refuse_change()')
  const { operationId } = await engine.call('accept', service(project), 'k', collection(walletId, 4_000_000))
  await status(engine, operationId, 'posting')
  await sleep(200)
  const { journals, balances } = await engine.dump()
  expect({ journals, balances }).toEqual({ journals: before.journals, balances: before.balances })
  await engine.query('DROP TRIGGER broken ON effects')
  await engine.call('recheck', project, operationId)
  await status(engine, operationId, 'completed')
  await reconcile(engine, rail)
}, 30_000)

test.concurrent('storage refuses rewritten history, newer schemas and files for unknown operations', async () => {
  const { engine, walletId } = await funded()
  for (const query of ['DELETE FROM journals', "UPDATE journals SET doc = '{}'", 'TRUNCATE effects', "UPDATE effects SET doc = '{}'", 'DELETE FROM attempts']) {
    await expect(engine.query(query)).rejects.toThrow('immutable')
  }
  const files = () => readdirSync(join(engine.data, 'momo-transaction')).filter(name => name.endsWith('.sqlite') && name !== 'metadata.sqlite').length
  const before = files()
  for (let i = 0; i < 5; i++) await expect(engine.call('get', project, crypto.randomUUID())).rejects.toThrow('NOT_FOUND')
  await engine.restart()
  expect(files()).toBe(before)
  await expect(engine.call('get', other, walletId)).rejects.toThrow('NOT_FOUND')
  await engine.query("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('later', 9999999999999)")
  await engine.restart()
  await expect(engine.call('balance', project, walletId)).rejects.toThrow('migrated by a different build')
}, 30_000)

test.concurrent('losing the whole workerd disk loses no payment', async () => {
  const { rail, engine, walletId } = await funded()
  rail.onStatus = async () => false
  const { operationId } = await engine.call('accept', service(project), 'k', payout(walletId, 4_000_000))
  await status(engine, operationId, 'unknown')
  await engine.stop()
  for (const name of ['momo-ledger', 'momo-transaction']) rmSync(join(engine.data, name), { recursive: true })
  rail.onStatus = async () => true
  await engine.restart()
  await until(async () => { await engine.call('repair'); return engine.call('get', project, operationId) }, op => op.status === 'completed', 20_000)
  expect([...rail.payments.values()].map(p => p.posts)).toEqual([1, 1])
  await reconcile(engine, rail)
}, 40_000)

test.concurrent('two engines on one database share balances and send each payment once', async () => {
  const { rail, engine, walletId } = await funded()
  const twin = await startEngine(rail, {}, { database: engine.database, base: engine.base })
  cleanups.push(() => twin.destroy())
  const engines = [engine, twin]
  // MWK 100,000 covers four of these six. Both engines get every request at the same moment.
  const ids = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
    const replies = await Promise.all(engines.map(each => retry(each, 'accept', service(project), `k${i}`, payout(walletId, 2_200_000))))
    expect(replies[0]).toEqual(replies[1])
    return replies[0].operationId as string
  }))
  const ends = await Promise.all(ids.map(id => until(async () => {
    await Promise.all(engines.map(each => each.call('repair')))
    return engine.call('get', project, id)
  }, op => ['completed', 'failed', 'review'].includes(op.status), 25_000)))
  expect(ends.map(op => op.status).sort()).toEqual(['completed', 'completed', 'completed', 'completed', 'failed', 'failed'])
  for (const p of rail.payments.values()) expect(p.posts).toBe(1)
  await reconcile(engine, rail)
}, 40_000)

test.concurrent('a refusal is never lost when two engines work on the same payment', async () => {
  const { rail, engine, walletId } = await funded()
  const twin = await startEngine(rail, {}, { database: engine.database, base: engine.base })
  cleanups.push(() => twin.destroy())
  rail.onPost = async () => { await sleep(150); return 'refuse' }
  const ends = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const [first] = await Promise.all([engine, twin].map(each => retry(each, 'accept', service(project), `k${i}`, payout(walletId, 500_000))))
    return until(async () => {
      await Promise.all([engine, twin].map(each => each.call('repair')))
      return engine.call('get', project, first.operationId)
    }, op => op.status === 'failed', 20_000)
  }))
  expect(new Set(ends.map(op => op.code))).toEqual(new Set(['PROVIDER_TEMPORARILY_UNAVAILABLE']))
  await reconcile(engine, rail)
}, 40_000)

test('V10: random SIGKILLs and network faults leave the ledger equal to the provider', async () => {
  const connections = ['main', 'b']
  const { rail, engine } = await boot({ connections, speed: 60 })
  let seed = 601
  const random = () => { seed = seed * 48_271 % 2_147_483_647; return seed / 2_147_483_647 }
  const owners = [project, other]
  const wallets = await Promise.all(owners.map(async owner => (await engine.call('createWallet', owner, { key: 'savings', currency: 'MWK', type: 'hybrid' })).id as string))
  for (const [i, owner] of owners.entries()) for (const connectionId of connections) await fund(engine, wallets[i] ?? '', 3_000_000, connectionId, owner)

  let chaos = true
  rail.onPost = async () => {
    if (!chaos) return 'ok'
    await sleep(random() * 40)
    const roll = random()
    return roll < 0.2 ? 'drop' : roll < 0.35 ? 'refuse' : roll < 0.45 ? 'fail' : 'ok'
  }
  rail.onStatus = async () => { if (chaos) await sleep(random() * 40); return !chaos || random() > 0.3 }
  const jobs = Array.from({ length: 24 }, (_, i) => {
    const at = i % 2
    const minor = 100_000 + Math.floor(random() * 900_000)
    return { owner: owners[at] ?? project, key: `job-${i}`, command: random() < 0.7 ? payout(wallets[at] ?? '', minor) : collection(wallets[at] ?? '', minor) }
  })
  let kills = 0
  const killer = (async () => { while (chaos) { await sleep(60 + random() * 250); await engine.restart(); kills++ } })()
  const accepted = await Promise.all(jobs.map(async (job, i) => {
    await sleep(i * 120)
    return { ...job, ...await retry(engine, 'accept', service(job.owner), job.key, job.command) as { operationId: string } }
  }))
  chaos = false
  await killer
  // A kill between saving and sending leaves nothing at the provider. After a day a person sends it again.
  await engine.restart({ speed: 30_000 })
  const resolved = accepted.map(async job => {
    await engine.call('resume', job.operationId)
    const op = await until(() => engine.call('get', job.owner, job.operationId), found => ['completed', 'failed', 'review'].includes(found.status), 25_000)
    if (op.status === 'review') await engine.call('resolve', job.owner, job.operationId, { action: 'retry', principalId: 'treasurer', reason: 'not on the dashboard' })
  })
  await Promise.all(resolved)
  const ends = await Promise.all(accepted.map(job => until(() => engine.call('get', job.owner, job.operationId), op => ['completed', 'failed'].includes(op.status), 25_000)))
  expect(kills).toBeGreaterThan(8)
  expect(ends.filter(op => op.status === 'completed').length).toBeGreaterThan(5)
  for (const p of rail.payments.values()) expect(p.posts).toBe(1)
  await reconcile(engine, rail, connections)
}, 60_000)
