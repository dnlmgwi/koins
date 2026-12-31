import { readFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import type { OperationRecord } from '@momo/core/coordinator'
import { openStorage } from '@momo/engine/storage'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { copyDatabase, database, pool, prepare } from './workerd/harness'
import { startPostgres } from './workerd/postgres'

// The storage alone, in Node, against a real PostgreSQL server.
const project = { applicationId: 'tili', merchantId: 'chikondi' }
const options = { sources: [{ connectionId: 'main', provider: 'pawapay', mode: 'pooled' as const }], now: Date.now }
const spec = (key: string) => ({ key, currency: 'MWK', type: 'hybrid' })
const op = (id: string, revision: number, more = {}): OperationRecord => ({
  ...project, id, fingerprint: 'f', principalId: 'p', createdAt: '', revision, status: 'created', plans: [], excluded: [], sends: 0, polls: 0, interventions: [],
  command: { kind: 'collection', phone: '265999000000', amount: { currency: 'MWK', minor: '1' } } as never, ...more,
})
let url = ''
let own = ''
beforeAll(async () => { url = (await database()).url(await copyDatabase()); own = (await database()).url(await copyDatabase()) }, 60_000)
afterAll(async () => (await database()).destroy())

test.concurrent('a save must follow the stored revision', async () => {
  const [a, b] = [openStorage(url, options), openStorage(url, options)]
  await a.save(op('one', 1))
  await expect(b.save(op('one', 1))).rejects.toThrow('changed by another engine')
  const saves = await Promise.allSettled([a.save(op('one', 2)), b.save(op('one', 2))])
  expect(saves.map(save => save.status).sort()).toEqual(['fulfilled', 'rejected'])
  await expect(b.save(op('one', 4))).rejects.toThrow('changed by another engine')
  expect((await b.load('one'))?.revision).toBe(2)
})

test.concurrent('callbacks find every attempt of an operation, and only on its connection', async () => {
  const storage = openStorage(url, options)
  await storage.save(op('routed', 1, { plans: [{ connectionId: 'a', providerId: 'x' }, { connectionId: 'b', providerId: 'y' }] }))
  expect(await storage.findRoute('a', 'x')).toBe('routed')
  expect(await storage.findRoute('b', 'y')).toBe('routed')
  expect(await storage.findRoute('a', 'y')).toBeUndefined()
})

test.concurrent('database errors never repeat customer data', async () => {
  const storage = openStorage(url, options)
  // PostgreSQL refuses a zero byte, and the driver would report the whole record.
  const error = await storage.save(op('bad\0', 1)).then(() => undefined, (caught: unknown) => caught)
  expect(error).toMatchObject({ name: 'StorageError' })
  expect(`${error} ${(error as Error).stack} ${JSON.stringify(error)}`).not.toContain('265999')
  expect(error).not.toHaveProperty('cause')
})

test.concurrent('the database address cannot weaken the safety settings', async () => {
  expect(() => openStorage(`${url}?options=-c%20synchronous_commit%3Doff`, options)).toThrow('may only set ssl options')
  expect(() => openStorage(`${url}?statement_timeout=0`, options)).toThrow('may only set ssl options')
})

test.concurrent.each(['read committed', 'repeatable read'])('engines cannot spend the same balance twice, or settle one provider payment twice, on a %s database', async level => {
  const name = await copyDatabase()
  const url = (await database()).url(name)
  const owner = pool(url)
  await owner.query(`ALTER DATABASE ${name} SET default_transaction_isolation = '${level}'`)
  await owner.end()
  const engines = [1, 2, 3, 4].map(() => openStorage(url, options))
  const [first] = engines
  const wallet = await first?.ledger('createWallet', [project, spec('shared')]) as { id: string }
  const amount = (minor: number) => ({ currency: 'MWK', minor: `${minor}` })
  const scope = (operationId: string) => ({ ...project, operationId, planVersion: '1', connectionId: 'main' })
  const deposit = (operationId: string) => {
    const shared = { providerId: 'deposit', connectionId: 'main', amount: amount(1000) }
    return [{
      ...scope(operationId), estimatedFee: amount(0),
      command: { kind: 'collection', amount: amount(1000), phone: '265999000000', reference: 'r', feeBearer: 'customer', onMismatch: 'review', allocation: { kind: 'fixed', lines: [{ walletId: wallet.id, amount: amount(1000) }] } },
      evidence: { request: { ...shared, kind: 'collection', reference: 'r', phone: '265999000000', network: 'AIRTEL_MWI' }, observation: { ...shared, outcome: 'paid' } },
    }]
  }
  const kept = (results: PromiseSettledResult<unknown>[]) => results.filter(result => result.status === 'fulfilled').length
  expect(kept(await Promise.allSettled(engines.map((engine, i) => engine.ledger('post', deposit(`d${i}`)))))).toBe(1)
  // Connections are open now, so these really overlap. Each round has money for one of the four.
  for (let round = 0; round < 10; round++) {
    const holds = await Promise.allSettled(engines.map((engine, i) => engine.ledger('reserve', [{
      ...scope(`p${round}-${i}`), expiresAt: new Date(Date.now() + 60_000).toISOString(), legs: [{ walletId: wallet.id, amount: amount(900) }],
      command: { kind: 'payout', walletId: wallet.id, amount: amount(850), maxFee: amount(50), beneficiaryId: 'b', reference: 'r', funding: { scope: 'direct' } },
    }])))
    expect(kept(holds)).toBe(1)
    const winner = holds.findIndex(hold => hold.status === 'fulfilled')
    const { id } = (holds[winner] as PromiseFulfilledResult<{ id: string }>).value
    await first?.ledger('transition', [{ ...scope(`p${round}-${winner}`), holdId: id, to: 'released' }])
  }
  // Money for all four now, but the daily limit has room for two.
  await first?.ledger('setLimits', [project, { currency: 'MWK', timezone: 'Africa/Blantyre', daily: '250' }, 0, 'key:1'])
  const small = await Promise.allSettled(engines.map((engine, i) => engine.ledger('reserve', [{
    ...scope(`limited-${i}`), expiresAt: new Date(Date.now() + 60_000).toISOString(), legs: [{ walletId: wallet.id, amount: amount(100) }],
    command: { kind: 'payout', walletId: wallet.id, amount: amount(100), maxFee: amount(0), beneficiaryId: 'b', reference: 'r', funding: { scope: 'direct' } },
  }])))
  expect(kept(small)).toBe(2)
  expect(await engines[3]?.ledger('limits', [project])).toMatchObject({ version: 1, used: { daily: '200' } })
})

test.concurrent('the engine login can run payments but not rewrite history', async () => {
  const server = await database()
  const name = await copyDatabase()
  const owner = pool(server.url(name))
  await owner.query(`CREATE ROLE momo_engine LOGIN; ${readFileSync('apps/engine/grants.sql', 'utf8')}`)
  const storage = openStorage(server.url(name, 'momo_engine'), options)
  await storage.ledger('createWallet', [project, spec('limited')])
  await storage.save(op('limited', 1))
  await storage.save(op('limited', 2))
  const engine = pool(server.url(name, 'momo_engine'))
  for (const query of ['UPDATE journals SET tenant = tenant', 'DELETE FROM effects', 'DELETE FROM operations', 'ALTER TABLE journals DISABLE TRIGGER ALL', 'DROP TABLE wallets']) {
    await expect(engine.query(query), query).rejects.toThrow(/permission denied|must be owner/)
  }
  await Promise.all([owner.end(), engine.end()])
})

test.concurrent('a stuck lock fails the call, and the next one works', async () => {
  const url = own // The lock would hold up the other tests.
  const sql = pool(url)
  const stuck = openStorage(url, options)
  const held = await sql.connect()
  await held.query(`SELECT pg_advisory_lock(${0x6d6f6d6f})`)
  await expect(stuck.ledger('createWallet', [project, spec('late')])).rejects.toThrow('Database error 57014')
  await held.query(`SELECT pg_advisory_unlock(${0x6d6f6d6f})`)
  held.release()
  await stuck.ledger('createWallet', [project, spec('late')])
  await sql.end()
}, 45_000)

test.concurrent('a silent network fails the call, and the next one works', async () => {
  let silent = false
  const target = new URL(url)
  const real = Number(target.port)
  const sockets: Socket[] = []
  const proxy = createServer(client => {
    const server = connect(real, target.hostname)
    sockets.push(client, server)
    const mute = silent
    client.on('data', chunk => { if (!silent && !mute) server.write(chunk) }).on('error', () => undefined).on('close', () => server.destroy())
    server.on('data', chunk => { if (!silent && !mute) client.write(chunk) }).on('error', () => undefined).on('close', () => client.destroy())
  })
  await new Promise<void>(done => proxy.listen(0, '127.0.0.1', done))
  target.port = `${(proxy.address() as { port: number }).port}`
  const storage = openStorage(target.href, options)
  await storage.ledger('createWallet', [project, spec('silent')])
  silent = true
  await expect(storage.ledger('createWallet', [project, spec('silent')])).rejects.toThrow('did not answer')
  silent = false
  await storage.ledger('createWallet', [project, spec('silent')])
  for (const socket of sockets) socket.destroy()
  proxy.close()
}, 45_000)

test.concurrent('a database crash loses no confirmed change, and the engine reconnects', async () => {
  const server = await startPostgres()
  await prepare(server)
  const storage = openStorage(server.url('momo_empty'), options)
  const confirmed: string[] = []
  let running = true
  let failures = 0
  const writers = Array.from({ length: 4 }, async (_, writer) => {
    for (let i = 0; running; i++) {
      await storage.ledger('createWallet', [project, spec(`${writer}-${i}`)])
        .then(wallet => confirmed.push((wallet as { id: string }).id), async () => { failures++; await new Promise(done => setTimeout(done, 20)) })
    }
  })
  for (let crash = 0; crash < 3; crash++) {
    const before = confirmed.length
    while (confirmed.length < before + 20) await new Promise(done => setTimeout(done, 5))
    await server.kill()
    await server.start()
  }
  const before = confirmed.length
  while (confirmed.length < before + 20) await new Promise(done => setTimeout(done, 5))
  running = false
  await Promise.all(writers)
  expect(failures).toBeGreaterThan(0)
  const sql = pool(server.url('momo_empty'))
  const stored = new Set((await sql.query('SELECT id FROM wallets')).rows.map(row => row.id))
  expect(confirmed.filter(id => !stored.has(id))).toEqual([])
  await sql.end()
  await server.destroy()
}, 30_000)

test.concurrent('more failures at BEGIN than connections do not use them up', async () => {
  const url = new URL((await database()).url(await copyDatabase()))
  const real = Number(url.port)
  let cut = 0
  const proxy = createServer(client => {
    const server = connect(real, url.hostname)
    client.on('data', chunk => {
      if (cut === 0 || !chunk.includes('begin')) return server.write(chunk)
      cut--
      client.destroy()
    }).on('error', () => undefined).on('close', () => server.destroy())
    server.on('data', chunk => client.write(chunk)).on('error', () => undefined)
  })
  await new Promise<void>(done => proxy.listen(0, '127.0.0.1', done))
  url.port = `${(proxy.address() as { port: number }).port}`
  const storage = openStorage(url.href, options)
  const make = () => storage.ledger('createWallet', [project, spec('k')])
  cut = 12
  for (let i = 0; i < 12; i++) await expect(make()).rejects.toThrow('Database error')
  await make()
  proxy.close()
}, 40000)
