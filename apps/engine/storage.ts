import type { Project } from '@momo/contracts'
import type { OperationRecord } from '@momo/core/coordinator'
import { createLedger, keyOf, type LedgerSource, type LedgerStore, memoryStore, spentBy } from '@momo/core/ledger'
import { MomoError } from '@momo/contracts/primitives'
import { apiKeys, approvers, attempts, balances, beneficiaries, effects, holds, installation, journals, limits, operations, wallets } from '@momo/engine/schema'
import { and, arrayContains, desc, eq, exists, gte, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import released from './migrations/meta/_journal.json' with { type: 'json' }

type Ledger = ReturnType<typeof createLedger>
export type Beneficiary = { phone: string; network: string }
export type ApiKey = { id: string; application: string; merchants: string[] | null; permissions: string[]; hash: string }
export type Method = Exclude<keyof Ledger, 'journals'>
const writes: readonly Method[] = ['reserve', 'transition', 'post', 'createWallet', 'moveWallet', 'setLimits']
export const methods: readonly Method[] = [...writes, 'balance', 'combined', 'statement', 'wallet', 'spendable', 'pool', 'deficits', 'limits']

/** Safe to log. Database errors are not, because they repeat the values of the query. */
class StorageError extends Error { override name = 'StorageError' }
function refuse(condition: unknown, message: string): asserts condition {
  if (!condition) throw new StorageError(message)
}
/** Held for a whole ledger change, so changes happen one at a time across every engine. */
const LEDGER_LOCK = 0x6d6f6d6f
const DEADLINE_MS = 20_000

function open(url: string) {
  // pg lets the address override the settings below, so it may only choose encryption.
  for (const key of new URL(url).searchParams.keys()) refuse(/^(ssl\w*|channel_binding|uselibpqcompat)$/.test(key), 'The database address may only set ssl options')
  const pool = new pg.Pool({
    connectionString: url, max: 10, connectionTimeoutMillis: 5000, application_name: 'momo',
    pipeline: true, // Send the queries of one Promise.all together, instead of waiting for each answer.
    // A lost engine must not keep the ledger locked, and a confirmed change must be on disk.
    statement_timeout: 10_000, idle_in_transaction_session_timeout: 10_000, options: '-c synchronous_commit=on',
  })
  const clients = new Set<pg.PoolClient>()
  // A dropped connection also fails its query, which is where it is handled. Unheard events would stop the process.
  pool.on('error', () => undefined)
  pool.on('connect', client => { clients.add(client); client.on('error', () => undefined) })
  pool.on('remove', client => { clients.delete(client) })
  return {
    /** Lend one connection, and drop it after a failure. Drizzle would lose it for good if BEGIN failed. */
    async lend<T>(work: (db: Database) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      let broken = true
      try {
        const result = await work(drizzle(client, { casing: 'snake_case' }))
        broken = false
        return result
      } catch (error) {
        broken = !(error instanceof MomoError)
        throw error
      } finally {
        client.release(broken)
      }
    },
    /** Drop every connection now. Their queries fail. */
    destroy() {
      for (const client of clients) (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy()
      pool.end().catch(() => undefined)
    },
  }
}
type Database = NodePgDatabase
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

const field = (value: unknown, name: string): unknown => typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
const name = (value: unknown, key: string) => { const found = field(value, key); return typeof found === 'string' ? found : '' }

/**
 * Load what one ledger call can need, let the ledger decide in memory, and return what it changed.
 * Asking for anything that was not loaded is an error, never an empty answer.
 */
async function loadSlice(tx: Tx, method: Method, args: readonly unknown[], now: number) {
  const [input] = args
  const owner = method === 'pool' ? '' : keyOf(name(input, 'applicationId'), name(input, 'merchantId'))
  const connection = method === 'pool' ? String(input) : name(input, 'connectionId')
  const operation = name(input, 'operationId')
  const request = field(input, 'request') ?? field(field(input, 'evidence'), 'request')
  const attempt = keyOf(connection, name(request, 'providerId'))
  const limited = ['reserve', 'setLimits', 'limits'].includes(method)
  const quarter = sql<string>`${holds.created} / 900000`
  // A margin over the ledger's own window. It filters exactly.
  const since = limited && method !== 'setLimits' ? now - 40 * 86_400_000 : undefined
  const effectKeys = ['posted', 'reversed'].map(effect => keyOf(owner, operation, effect))

  const memory = memoryStore()
  // ponytail: loads every open hold on the connection, so cost grows with payouts in flight. Keep sums in SQL when
  // the benchmark in docs/engine.md is no longer enough. Statements load every journal of one merchant.
  const [walletRows, holdRows, balanceRows, effectRows, attemptRows, journalRows, limitRows, spentRows] = await Promise.all([
    tx.select({ doc: wallets.doc }).from(wallets).where(eq(wallets.tenant, owner)).orderBy(wallets.seq),
    tx.select({ doc: holds.doc }).from(holds).where(or(
      and(eq(holds.open, true), or(eq(holds.connection, connection), eq(holds.tenant, owner))),
      and(eq(holds.tenant, owner), eq(holds.operation, operation)),
    )).orderBy(holds.seq),
    tx.select().from(balances).where(inArray(balances.tenant, ['', owner])),
    operation ? tx.select().from(effects).where(inArray(effects.key, effectKeys)) : [],
    operation ? tx.select().from(attempts).where(eq(attempts.key, attempt)) : [],
    method === 'statement' ? tx.select({ doc: journals.doc }).from(journals).where(eq(journals.tenant, owner)).orderBy(journals.seq) : [],
    limited ? tx.select({ doc: limits.doc }).from(limits).where(eq(limits.tenant, owner)).orderBy(desc(limits.version)).limit(1) : [],
    // Summed here, so a busy merchant does not slow the others down. Every time zone is a whole number of quarter hours.
    since === undefined ? [] : tx.select({ at: quarter, minor: sql<string>`sum(${holds.spent})` }).from(holds).where(and(
      eq(holds.tenant, owner), gte(holds.created, since), isNotNull(holds.spent),
      exists(tx.select({ one: sql`1` }).from(limits).where(eq(limits.tenant, owner))),
    )).groupBy(quarter),
  ])
  for (const { doc } of walletRows) memory.putWallet(owner, doc)
  for (const { doc } of holdRows) memory.putHold(owner, doc)
  for (const { account, minor } of balanceRows) memory.putBalance(account, minor)
  for (const { key, doc } of effectRows) memory.putEffect(key, doc)
  for (const { key } of attemptRows) memory.putAttempt(key)
  for (const { doc } of journalRows) memory.addJournal(owner, doc)

  for (const { doc } of limitRows) memory.addLimits(owner, doc)

  const loaded = (condition: boolean) => refuse(condition, 'The ledger asked for a record that was not loaded')
  const accountOwner = (account: string) => {
    const [, , , applicationId, merchantId] = JSON.parse(account) as string[]
    return applicationId === undefined || merchantId === undefined ? '' : keyOf(applicationId, merchantId)
  }
  const changed = {
    wallets: new Map<string, typeof wallets.$inferInsert>(), holds: new Map<string, typeof holds.$inferInsert>(),
    balances: new Map<string, typeof balances.$inferInsert>(), effects: [] as (typeof effects.$inferInsert)[],
    attempts: [] as (typeof attempts.$inferInsert)[], journals: [] as (typeof journals.$inferInsert)[],
    limits: [] as (typeof limits.$inferInsert)[],
  }
  const store: LedgerStore = {
    ...memory,
    wallets: tenant => { loaded(tenant === owner); return memory.wallets(tenant) },
    wallet: (tenant, id) => { loaded(tenant === owner); return memory.wallet(tenant, id) },
    holdsFor: (tenant, id) => { loaded(tenant === owner && id === operation); return memory.holdsFor(tenant, id) },
    spent: (tenant, from) => { loaded(tenant === owner && since !== undefined && from >= since); return spentRows.map(row => ({ at: Number(row.at) * 900_000, minor: BigInt(row.minor) })) },
    limits: tenant => { loaded(tenant === owner && limited); return memory.limits(tenant) },
    addLimits: (tenant, doc) => { memory.addLimits(tenant, doc); changed.limits.push({ tenant, version: doc.version, doc }) },
    balance: account => { loaded(['', owner].includes(accountOwner(account))); return memory.balance(account) },
    effect: key => { loaded(effectKeys.includes(key)); return memory.effect(key) },
    hasAttempt: key => { loaded(key === attempt); return memory.hasAttempt(key) },
    journals: tenant => { loaded(tenant === owner && method === 'statement'); return memory.journals(tenant) },
    putWallet: (tenant, wallet) => {
      memory.putWallet(tenant, wallet)
      changed.wallets.set(wallet.id, { tenant, id: wallet.id, key: wallet.key, doc: wallet })
    },
    putHold: (tenant, hold) => {
      memory.putHold(tenant, hold)
      changed.holds.set(hold.id, {
        id: hold.id, tenant, operation: hold.operationId, plan: hold.planVersion, connection: hold.connectionId,
        open: hold.status === 'held' || hold.status === 'in-flight', created: hold.createdAt, spent: spentBy(hold) ?? null, doc: hold,
      })
    },
    putBalance: (account, minor) => {
      memory.putBalance(account, minor)
      changed.balances.set(account, { account, tenant: accountOwner(account), minor })
    },
    putEffect: (key, doc) => { memory.putEffect(key, doc); changed.effects.push({ key, doc }) },
    putAttempt: key => { memory.putAttempt(key); changed.attempts.push({ key }) },
    addJournal: (tenant, doc) => { memory.addJournal(tenant, doc); changed.journals.push({ id: doc.id, tenant, doc }) },
  }
  return { store, changed }
}

async function saveSlice(tx: Tx, changed: Awaited<ReturnType<typeof loadSlice>>['changed']) {
  const newDoc = { doc: sql`excluded.doc` }
  const rows = { wallets: [...changed.wallets.values()], holds: [...changed.holds.values()], balances: [...changed.balances.values()] }
  // Effects, attempts and journals are only ever added. A duplicate fails the whole change.
  await Promise.all([
    rows.wallets.length && tx.insert(wallets).values(rows.wallets).onConflictDoUpdate({ target: [wallets.tenant, wallets.id], set: newDoc }),
    rows.holds.length && tx.insert(holds).values(rows.holds).onConflictDoUpdate({ target: holds.id, set: { ...newDoc, open: sql`excluded.open`, spent: sql`excluded.spent` } }),
    rows.balances.length && tx.insert(balances).values(rows.balances).onConflictDoUpdate({ target: balances.account, set: { minor: sql`excluded.minor` } }),
    changed.effects.length && tx.insert(effects).values(changed.effects),
    changed.attempts.length && tx.insert(attempts).values(changed.attempts),
    changed.limits.length && tx.insert(limits).values(changed.limits),
    changed.journals.length && tx.insert(journals).values(changed.journals),
  ])
}

/** PostgreSQL holds every financial record. Nothing is cached, so several engines may share one database. */
export function openStorage(url: string, options: { sources: readonly LedgerSource[]; now: () => number; environment?: string | undefined }) {
  let client = open(url)
  let checked = false
  let writing: Promise<unknown> = Promise.resolve()

  async function use<T>(work: (db: Database) => Promise<T>): Promise<T> {
    const current = client
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, fail) => {
      timer = setTimeout(() => {
        // The network went silent. The change may have been saved, so callers must repeat it, never assume.
        if (client === current) client = open(url)
        current.destroy()
        fail(new StorageError('The database did not answer'))
      }, DEADLINE_MS)
    })
    const run = () => current.lend(async db => {
      if (!checked) {
        // Run migrations before starting a new build, and never run an old build on newer tables.
        const { rows: [row] } = await db.execute(sql`SELECT max(created_at) AS version FROM drizzle.__drizzle_migrations`)
        refuse(Number(row?.version) === released.entries.at(-1)?.when, 'The database was migrated by a different build')
        if (options.environment !== undefined) {
          const [marked] = await db.select().from(installation)
          refuse(marked?.environment === options.environment, 'The database belongs to a different pawaPay environment')
        }
        checked = true
      }
      return work(db)
    })
    try {
      return await Promise.race([run(), late])
    } catch (error) {
      if (error instanceof MomoError || error instanceof StorageError) throw error
      const code = name(field(error, 'cause'), 'code') || name(error, 'code')
      throw new StorageError(`Database error ${/^\w{1,40}$/.test(code) ? code : 'unknown'}`)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const decide = async (tx: Tx, method: Method, args: readonly unknown[]) => {
    const { store, changed } = await loadSlice(tx, method, args, options.now())
    const ledger = createLedger({ ...options, store })
    return { changed, result: await (ledger[method] as (...args: readonly unknown[]) => unknown)(...args) }
  }
  return {
    async ledger(method: Method, args: readonly unknown[]): Promise<unknown> {
      if (!methods.includes(method)) throw new MomoError('UNSUPPORTED')
      // Reads see one moment and change nothing. A hold they find expired is saved by the next change that meets it.
      if (!writes.includes(method)) {
        return use(db => db.transaction(async tx => (await decide(tx, method, args)).result, { isolationLevel: 'repeatable read', accessMode: 'read only' }))
      }
      // Queue here too, so waiting changes do not use up the connections.
      const next = writing.catch(() => undefined).then(() => use(db => db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${LEDGER_LOCK})`)
        const { result, changed } = await decide(tx, method, args)
        await saveSlice(tx, changed)
        return result
        // The lock may wait, so each query after it must see the latest data, whatever the database's default.
      }, { isolationLevel: 'read committed' })))
      writing = next
      return next
    },

    async load(id: string): Promise<OperationRecord | undefined> {
      const [row] = await use(async db => db.select({ doc: operations.doc }).from(operations).where(eq(operations.id, id)))
      return row?.doc
    },
    /** Fails unless it follows the stored revision, so an engine acting on an old copy stops before it sends. */
    async save(op: OperationRecord) {
      const values = {
        id: op.id, tenant: keyOf(op.applicationId, op.merchantId), status: op.status, revision: op.revision,
        nextAt: op.nextAt === undefined ? null : Math.ceil(op.nextAt), attempts: op.plans.map(plan => keyOf(plan.connectionId, plan.providerId)), doc: op,
      }
      const saved = await use(async db => op.revision === 1
        ? db.insert(operations).values(values).onConflictDoNothing().returning({ id: operations.id })
        : db.update(operations).set(values).where(and(eq(operations.id, op.id), eq(operations.revision, op.revision - 1))).returning({ id: operations.id }))
      refuse(saved.length === 1, 'The operation was changed by another engine')
    },
    async findRoute(connectionId: string, providerId: string): Promise<string | undefined> {
      const [row] = await use(async db => db.select({ id: operations.id }).from(operations).where(arrayContains(operations.attempts, [keyOf(connectionId, providerId)])))
      return row?.id
    },
    /** Only a key that is still valid. Read on every request, so a revoked key stops at once. */
    async apiKey(id: string): Promise<ApiKey | undefined> {
      const [row] = await use(async db => db.select({
        id: apiKeys.id, application: apiKeys.application, merchants: apiKeys.merchants, permissions: apiKeys.permissions, hash: apiKeys.hash,
      }).from(apiKeys).where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt), or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`)))))
      return row
    },
    async approver(application: string, id: string): Promise<string | undefined> {
      const [row] = await use(async db => db.select({ publicKey: approvers.publicKey }).from(approvers)
        .where(and(eq(approvers.id, id), eq(approvers.application, application), isNull(approvers.revokedAt))))
      return row?.publicKey
    },
    async approvalAbove(project: Project): Promise<string | undefined> {
      const [row] = await use(async db => db.select({ doc: limits.doc }).from(limits)
        .where(eq(limits.tenant, keyOf(project.applicationId, project.merchantId))).orderBy(desc(limits.version)).limit(1))
      return row?.doc.approvalAbove
    },
    async walletByKey(project: Project, key: string): Promise<string | undefined> {
      const [row] = await use(async db => db.select({ id: wallets.id }).from(wallets)
        .where(and(eq(wallets.tenant, keyOf(project.applicationId, project.merchantId)), eq(wallets.key, key))))
      return row?.id
    },
    async beneficiary(project: Project, id: string): Promise<Beneficiary | undefined> {
      const [row] = await use(async db => db.select({ phone: beneficiaries.phone, network: beneficiaries.network }).from(beneficiaries)
        .where(and(eq(beneficiaries.tenant, keyOf(project.applicationId, project.merchantId)), eq(beneficiaries.id, id))))
      return row
    },
    /** Repeating it is safe. The same ID with another number is a conflict. */
    async addBeneficiary(project: Project, id: string, to: Beneficiary, createdBy: string) {
      const tenant = keyOf(project.applicationId, project.merchantId)
      await use(async db => db.insert(beneficiaries).values({ tenant, id, phone: to.phone, network: to.network, createdBy }).onConflictDoNothing())
      const stored = await this.beneficiary(project, id)
      if (stored?.phone !== to.phone || stored.network !== to.network) throw new MomoError('CONFLICT')
    },
    /** Operations that should have had work before this time. */
    async overdue(before: number): Promise<string[]> {
      const rows = await use(async db => db.select({ id: operations.id }).from(operations).where(lte(operations.nextAt, before)).orderBy(operations.nextAt))
      return rows.map(row => row.id)
    },
  }
}
export type Storage = ReturnType<typeof openStorage>
