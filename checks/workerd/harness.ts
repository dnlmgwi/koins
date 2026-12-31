import { type ChildProcess, spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { bundle } from '../../apps/gateway/build'
import { type Postgres, startPostgres } from './postgres'

// The package exports the path of its platform binary.
const workerd: string = createRequire(import.meta.url)('workerd').default

type Payment = { connectionId: string; path: string; amount: number; executed: boolean; posts: number }
type Fault = 'ok' | 'lost' | 'drop' | 'refuse' | 'fail'

/** A simulated pawaPay. It outlives every engine crash and records what really happened. */
export async function startRail() {
  const payments = new Map<string, Payment & { body: Record<string, unknown> }>()
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const rail = {
    url: '', payments, keyRequests: 0,
    /** Called when a payment request arrives, before anything is recorded. */
    onPost: async (_: { id: string; repeat: boolean }): Promise<Fault> => 'ok',
    /** Called when a lookup arrives. Return false to drop the connection. */
    onStatus: async (): Promise<boolean> => true,
    /** Headers and body of a signed callback, as notify arguments. */
    callback(id: string, privateKey = keys.privateKey, unknown = 'main'): [string, Record<string, string>, string] {
      const { connectionId = unknown, path } = payments.get(id) ?? {}
      const body = JSON.stringify({ [path === '/v2/deposits' ? 'depositId' : 'payoutId']: id, status: 'COMPLETED' })
      const digest = `sha-512=:${createHash('sha512').update(body).digest('base64')}:`
      const at = Math.floor(Date.now() / 1000)
      const values = { '@method': 'POST', '@authority': 'momo.example', '@path': `/hooks/${connectionId}`, 'content-digest': digest }
      const input = `(${Object.keys(values).map(name => `"${name}"`).join(' ')});alg="ecdsa-p256-sha256";keyid="rail";created=${at};expires=${at + 60}`
      const text = [...Object.entries(values).map(([name, value]) => `"${name}": ${value}`), `"@signature-params": ${input}`].join('\n')
      return [connectionId, {
        'content-type': 'application/json', 'content-digest': digest, 'signature-input': `sig-pp=${input}`,
        signature: `sig-pp=:${sign('sha256', Buffer.from(text), privateKey).toString('base64')}:`,
      }, body]
    },
    close: () => server.close(),
  }
  const server: Server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const path = request.url ?? ''
    const reply = (value: unknown) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)) }
    if (path === '/v2/active-conf') {
      const open = { status: 'OPERATIONAL', decimalsInAmount: 'TWO_PLACES', minAmount: '1', maxAmount: '7500000' }
      return reply({ countries: [{ country: 'MWI', providers: [{ provider: 'AIRTEL_MWI', currencies: [{ currency: 'MWK', operationTypes: { DEPOSIT: open, PAYOUT: open } }] }] }] })
    }
    if (path === '/v2/public-key/http') rail.keyRequests++
    if (path === '/v2/public-key/http') return reply([{ id: 'rail', key: keys.publicKey.export({ format: 'pem', type: 'spki' }) }])
    if (request.method === 'GET') {
      if (!await rail.onStatus()) return response.destroy()
      const found = payments.get(path.split('/').at(-1) ?? '')
      return reply(found ? { status: 'FOUND', data: { ...found.body, status: found.executed ? 'COMPLETED' : 'FAILED', providerTransactionId: 'net-1' } } : { status: 'NOT_FOUND' })
    }
    const body = JSON.parse(text)
    if (path === '/v2/predict-provider') return reply({ country: 'MWI', provider: 'AIRTEL_MWI', phoneNumber: body.phoneNumber.replace('+', '') })
    const id = body.depositId ?? body.payoutId
    const field = body.depositId ? 'depositId' : 'payoutId'
    const old = payments.get(id)
    const fault = await rail.onPost({ id, repeat: old !== undefined })
    if (fault === 'lost') return response.destroy()
    if (old) {
      old.posts++
      return reply({ [field]: id, status: 'DUPLICATE_IGNORED' })
    }
    if (fault === 'refuse') return reply({ [field]: id, status: 'REJECTED', failureReason: { failureCode: 'PROVIDER_TEMPORARILY_UNAVAILABLE' } })
    const connectionId = String(request.headers.authorization).replace('Bearer ', '')
    payments.set(id, { connectionId, path, amount: Math.round(Number(body.amount) * 100), executed: fault !== 'fail', posts: 1, body })
    if (fault === 'drop') return response.destroy()
    reply({ [field]: id, status: 'ACCEPTED' })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  rail.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return rail
}
export type Rail = Awaited<ReturnType<typeof startRail>>

let built: Promise<string> | undefined
const bundled = () => built ??= (async () => {
  const dir = mkdtempSync(join(tmpdir(), 'momo-engine-'))
  await bundle('checks/workerd/worker.ts', join(dir, 'worker.js'))
  return dir
})()

/** One connection for the test itself. */
export function pool(url: string) {
  return new pg.Pool({ connectionString: url, max: 1 }).on('error', () => undefined)
}
/** Create the migrated, empty database momo_empty. */
export async function prepare(started: Postgres) {
  await admin('CREATE DATABASE momo_empty', started)
  const sql = pool(started.url('momo_empty'))
  await migrate(drizzle(sql), { migrationsFolder: 'apps/engine/migrations' })
  await sql.end()
  return started
}
/** One PostgreSQL server per test file, with a database per engine. */
let server: Promise<Postgres> | undefined
export const database = (fsync = false) => server ??= startPostgres(fsync).then(prepare)
async function admin(statement: string, from?: Postgres) {
  const sql = pool((from ?? await database()).url('postgres'))
  try { await sql.query(statement) } finally { await sql.end() }
}
/** A backup, or a fresh deployment. Nothing may be connected to the source. */
export async function copyDatabase(source = 'momo_empty') {
  const name = `momo_${crypto.randomUUID().replaceAll('-', '')}`
  await database()
  await admin(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${source}'`)
  await admin(`CREATE DATABASE ${name} TEMPLATE ${source}`)
  return name
}

export type EngineOptions = { connections?: string[]; crashAt?: number; speed?: number; paused?: boolean }

/** One workerd process over one data directory. stop is SIGKILL, so nothing gets to clean up. */
export async function startEngine(rail: Rail, options: EngineOptions = {}, from?: { database: string; base: number }) {
  const data = mkdtempSync(join(tmpdir(), 'momo-data-'))
  const base = from?.base ?? Date.now()
  const name = from?.database ?? await copyDatabase()
  const url = (await database()).url(name)
  const sql = pool(url)
  const dir = await bundled()
  const file = join(dir, `${crypto.randomUUID()}.capnp`)
  const text = (name: string, value: unknown) => `(name = "${name}", text = "${value}")`
  const configure = ({ connections = ['main'], crashAt = 0, speed = 300, paused = false }: EngineOptions) => writeFileSync(file, `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = .engine), (name = "disk", disk = (path = "${data}", writable = true)), (name = "rail", network = (allow = ["private"]))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]
);
const engine :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")], compatibilityDate = "2026-12-01", globalOutbound = "rail",
  durableObjectNamespaces = [(className = "LedgerObject", uniqueKey = "momo-ledger", enableSql = true), (className = "TransactionObject", uniqueKey = "momo-transaction", enableSql = true)],
  durableObjectStorage = (localDisk = "disk"),
  bindings = [(name = "LEDGER", durableObjectNamespace = "LedgerObject"), (name = "TRANSACTIONS", durableObjectNamespace = "TransactionObject"),
    ${[text('RAIL', rail.url), text('DATABASE', url), text('BASE', base), text('SPEED', speed), text('CRASH_AT', crashAt), text('CONNECTIONS', connections.join(',')), text('PAUSED', paused)].join(', ')}]
);`)
  let child: ChildProcess
  let port = 0
  let stopped: Promise<unknown>
  const start = async (next: EngineOptions) => {
    configure(next)
    child = spawn(workerd, ['serve', file, '--control-fd', '3'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] })
    let log = ''
    child.stderr?.on('data', chunk => { log += chunk })
    stopped = new Promise(done => child.once('exit', done))
    port = await new Promise<number>((done, fail) => {
      child.stdio[3]?.on('data', chunk => { const event = JSON.parse(String(chunk).split('\n')[0] ?? '{}'); if (event.port) done(event.port) })
      child.once('exit', status => fail(Error(`workerd exited ${status}: ${log}`)))
    })
  }
  await start(options)
  const engine = {
    data, base, database: name,
    /** Everything a balance check needs, straight from PostgreSQL. */
    async dump() {
      const { rows: journals } = await sql.query('SELECT doc FROM journals ORDER BY seq')
      const { rows: balances } = await sql.query('SELECT account, minor FROM balances')
      const { rows: [count] } = await sql.query('SELECT (SELECT count(*)::int FROM holds WHERE open) AS open, (SELECT count(*)::int FROM operations WHERE next_at IS NOT NULL) AS due')
      return {
        journals: journals.map(row => JSON.parse(row.doc)), open: Number(count?.open), due: Number(count?.due),
        balances: Object.fromEntries(balances.map(row => [String(row.account), String(row.minor)])),
      }
    },
    query: (statement: string) => sql.query(statement),
    kill: () => { child.kill('SIGKILL') },
    async stop() { engine.kill(); await stopped },
    /** Alarms keep the real time they were set for, so resume operations after changing speed. */
    async restart(next: EngineOptions = {}) { await engine.stop(); await start({ ...options, ...next }) },
    /** Null when the engine died or reset before answering, as a client would see it. */
    // biome-ignore lint/suspicious/noExplicitAny: test replies are asserted by shape
    async call(fn: string, ...args: unknown[]): Promise<any> {
      const response = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify({ fn, args }) }).catch(() => null)
      const { value, error } = await response?.json().catch(() => null) ?? { error: 'DISCONNECTED' }
      if (error) throw Error(error)
      return value
    },
    async destroy() { await engine.stop(); await sql.end(); rmSync(data, { recursive: true, force: true }) },
  }
  return engine
}
export type Engine = Awaited<ReturnType<typeof startEngine>>

/** The deployed configuration file with the real gateway, on free ports and against the simulated pawaPay. */
export async function startGateway(rail: Rail, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'momo-engine-gateway-'))
  await bundle('checks/workerd/gateway.ts', join(dir, 'worker.js'), { RAIL_URL: JSON.stringify(rail.url) })
  copyFileSync('apps/gateway/momo.capnp', join(dir, 'momo.capnp'))
  const child = spawn(workerd, ['serve', join(dir, 'momo.capnp'), '--control-fd', '3', '--directory-path', `disk=${dir}`,
    '--socket-addr', 'http=127.0.0.1:0', '--socket-addr', 'internal=127.0.0.1:0'], { env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { log += chunk })
  const ports = await new Promise<Record<string, number>>((done, fail) => {
    const found: Record<string, number> = {}
    let text = ''
    child.stdio[3]?.on('data', chunk => {
      text += chunk
      for (const line of text.split('\n').slice(0, -1)) {
        const event = JSON.parse(line)
        if (event.socket) found[event.socket] = event.port
      }
      if (found.http && found.internal) done(found)
    })
    child.once('exit', status => fail(Error(`workerd exited ${status}: ${log}`)))
  })
  return {
    url: `http://127.0.0.1:${ports.http}`, internal: `http://127.0.0.1:${ports.internal}`, log: () => log,
    async destroy() {
      const gone = new Promise(done => child.once('exit', done))
      child.kill('SIGKILL')
      await gone
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
