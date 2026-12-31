import type { Command, Project } from '@momo/contracts'
import type { Actor } from '@momo/contracts/ports'
import { MomoError, type MomoErrorCode } from '@momo/contracts/primitives'
import { type CoordinatorOptions, createCoordinator, type OperationRecord } from '@momo/core/coordinator'
import { commandIdentity, uuidFrom } from '@momo/core/identity'
import type { createLedger } from '@momo/core/ledger'
import { approve } from '@momo/engine/approvals'
import { type ApiKey, type Beneficiary, type Method, methods, openStorage, type Storage } from '@momo/engine/storage'
import { DurableObject } from 'cloudflare:workers'

/** Built once per object from its bindings. Keep it identical on every restart. */
export type EngineConfig = Omit<CoordinatorOptions, 'ledger' | 'store' | 'scheduler' | 'resolveBeneficiary'> & {
  /** Defaults to the beneficiaries registered through the engine. */
  resolveBeneficiary?: CoordinatorOptions['resolveBeneficiary']
  /** Refuse a database that was set up for another environment. */
  environment?: string
  /** PostgreSQL connection string. Migrate the database before starting. */
  database: string
}
export type EngineEnv = {
  LEDGER: DurableObjectNamespace<LedgerBase>
  TRANSACTIONS: DurableObjectNamespace<TransactionBase>
}
type LedgerApi = ReturnType<typeof createLedger>
type Client = { [K in Method]: (...args: Parameters<LedgerApi[K]>) => Promise<Awaited<ReturnType<LedgerApi[K]>>> }

/** How long an operation may miss its wake-up before it is repaired, and how often to look. */
const REPAIR_MS = 5 * 60_000
const REPAIR_BATCH = 100
/** The key of the wallet that pays a merchant's collection fees, unless the configuration names another. */
const FEE_WALLET = 'fees'
/** How soon a payment looks again when its state could not be read. */
const RETRY_MS = 60_000

/** Calls between objects lose the error class but keep its code. Needs compatibility date 2026-12-01. */
async function remote<T>(call: Promise<unknown>): Promise<T> {
  try {
    return await call as T
  } catch (error) {
    if (error instanceof Error && error.name === 'MomoError' && 'code' in error) throw new MomoError(error.code as MomoErrorCode)
    throw error
  }
}

/**
 * Alarms use the machine clock. The configured clock may differ in tests. Rounded up, so an alarm
 * never fires just before its work is due.
 */
const alarmTime = (at: number, now: () => number) => Math.ceil(Date.now() + Math.max(0, at - now()))

/**
 * The way to PostgreSQL. Connections cannot be shared between requests outside an object, and one per
 * payment would be too many. It keeps no financial data, so losing it or running two is harmless.
 */
class LedgerBase extends DurableObject<EngineEnv> {
  readonly #storage: Storage
  readonly #connections: EngineConfig['connections']
  readonly #now: () => number

  constructor(ctx: DurableObjectState, env: EngineEnv, config: EngineConfig) {
    super(ctx, env)
    this.#now = config.now ?? Date.now
    this.#storage = openStorage(config.database, { sources: config.connections.map(c => c.source), now: this.#now, environment: config.environment })
    this.#connections = config.connections
    // workerd sometimes loses an alarm and leaves it in the past, so an overdue one is set again.
    ctx.blockConcurrencyWhile(async () => {
      const at = await ctx.storage.getAlarm()
      if (at === null) await this.#watch()
      else if (at < Date.now()) await ctx.storage.setAlarm(Date.now())
    })
  }
  #watch() { return this.ctx.storage.setAlarm(alarmTime(this.#now() + REPAIR_MS, this.#now)) }

  async call(method: Method, args: readonly unknown[]): Promise<unknown> { return this.#storage.ledger(method, args) }
  async load(operationId: string): Promise<OperationRecord | undefined> { return this.#storage.load(operationId) }
  async save(op: OperationRecord) { return this.#storage.save(op) }
  async findRoute(connectionId: string, providerId: string): Promise<string | undefined> { return this.#storage.findRoute(connectionId, providerId) }

  async apiKey(id: string): Promise<ApiKey | undefined> { return this.#storage.apiKey(id) }
  async beneficiary(project: Project, id: string): Promise<Beneficiary | undefined> { return this.#storage.beneficiary(project, id) }
  async addBeneficiary(...args: Parameters<Storage['addBeneficiary']>) { return this.#storage.addBeneficiary(...args) }
  async walletByKey(project: Project, key: string): Promise<string | undefined> { return this.#storage.walletByKey(project, key) }

  async approve(project: Project, key: string, command: Command, approval?: string): Promise<string | undefined> {
    return approve(this.#storage, this.#now(), project, key, command, approval)
  }

  /** Checked here because this object lives on, so the provider's keys and its limit on fetching them do too. */
  async verify(connectionId: string, incoming: Request): Promise<{ connectionId: string; providerId: string }> {
    const connection = this.#connections.find(c => c.source.connectionId === connectionId)
    if (!connection) throw new MomoError('NOT_FOUND')
    const hint = await connection.provider.verifyNotification(incoming)
    return { connectionId: hint.connectionId, providerId: hint.providerId }
  }

  repair() { return this.alarm() }
  /** Wake operations that missed their alarm, including after the local disk was lost. */
  override async alarm() {
    try {
      const overdue = await this.#storage.overdue(this.#now() - REPAIR_MS)
      for (let at = 0; at < overdue.length; at += REPAIR_BATCH) {
        // One that cannot be reached stays overdue for the next round.
        await Promise.allSettled(overdue.slice(at, at + REPAIR_BATCH).map(id => this.env.TRANSACTIONS.getByName(id).rearm(id)))
      }
    } finally {
      await this.#watch()
    }
  }
}

function ledgerClient(env: EngineEnv) {
  // A stub stays broken after its object resets, so take a new one for every call.
  const stub = () => env.LEDGER.getByName('ledger')
  const api = Object.fromEntries(methods.map(name => [name, (...args: unknown[]) => remote(stub().call(name, args))])) as Client
  return { stub, api }
}

/** Runs one payment. Its disk holds only the payment's ID and wake-up. The payment itself is in PostgreSQL. */
class TransactionBase extends DurableObject<EngineEnv> {
  readonly #coordinator: ReturnType<typeof createCoordinator>
  readonly #load: (id: string) => Promise<OperationRecord | undefined>
  readonly #now: () => number

  constructor(ctx: DurableObjectState, env: EngineEnv, config: EngineConfig) {
    super(ctx, env)
    const { stub, api } = ledgerClient(env)
    this.#now = config.now ?? Date.now
    this.#load = async id => await stub().load(id)
    this.#coordinator = createCoordinator({
      resolveBeneficiary: async (project, id) => {
        const found: Beneficiary | undefined = await stub().beneficiary(project, id)
        if (!found) throw new MomoError('NOT_FOUND')
        return found
      },
      feeWallet: (project, _): Promise<string | undefined> => stub().walletByKey(project, FEE_WALLET),
      approve: (...args) => remote<string | undefined>(stub().approve(...args)),
      ...config, ledger: api,
      store: {
        get: this.#load, set: (_, op) => stub().save(op),
        values: async () => {
          const op = await this.#own()
          return op ? [op] : []
        },
      },
      scheduler: { wakeAt: at => ctx.storage.setAlarm(alarmTime(Date.parse(at), this.#now)) },
    })
  }
  async #own() {
    const id = await this.ctx.storage.get<string>('id')
    return id === undefined ? undefined : this.#load(id)
  }

  async accept(operationId: string, actor: Actor, key: string, command: Command, approval?: string) {
    await this.ctx.storage.put('id', operationId)
    return this.#coordinator.accept(actor, key, command, approval)
  }
  async resume(operationId: string) {
    await this.ctx.storage.put('id', operationId)
    return this.#coordinator.resume(operationId)
  }
  async notified(operationId: string, hint: { providerId: string; connectionId: string }) {
    await this.ctx.storage.put('id', operationId)
    return this.#coordinator.notified(hint)
  }
  async resolve(...args: Parameters<ReturnType<typeof createCoordinator>['resolve']>) {
    await this.ctx.storage.put('id', args[1])
    return this.#coordinator.resolve(...args)
  }
  async get(project: Project, operationId: string) { return this.#coordinator.get(project, operationId) }

  /** Set the alarm from the saved state. */
  async rearm(operationId: string) {
    await this.ctx.storage.put('id', operationId)
    const op = await this.#load(operationId)
    if (op?.nextAt !== undefined) await this.ctx.storage.setAlarm(alarmTime(op.nextAt, this.#now))
  }
  override async alarm() {
    // Set the next alarm first. If the database is down, the payment looks again instead of waiting for repair.
    await this.ctx.storage.setAlarm(alarmTime(this.#now() + RETRY_MS, this.#now))
    await this.#coordinator.runDue() // Failures are saved with their next attempt.
    const op = await this.#own()
    if (op?.nextAt !== undefined) await this.ctx.storage.setAlarm(alarmTime(op.nextAt, this.#now))
    else await this.ctx.storage.deleteAlarm()
  }
}

/**
 * Durable Object classes for one configuration. Export both from the worker and bind them as
 * LEDGER and TRANSACTIONS with SQLite storage.
 */
export function defineEngine<Env extends EngineEnv>(configure: (env: Env) => EngineConfig) {
  return {
    LedgerObject: class extends LedgerBase {
      constructor(ctx: DurableObjectState, env: Env) { super(ctx, env, configure(env)) }
    },
    TransactionObject: class extends TransactionBase {
      constructor(ctx: DurableObjectState, env: Env) { super(ctx, env, configure(env)) }
    },
  }
}

/** Internal client with no authentication. The M07 gateway must derive the actor and project before calling it. */
export function createEngine(env: EngineEnv) {
  const { stub, api } = ledgerClient(env)
  /** Addressing an object creates its file, so unknown IDs must be stopped here. */
  async function existing(project: Project | undefined, operationId: string) {
    const op = await stub().load(operationId)
    if (!op || (project && (op.applicationId !== project.applicationId || op.merchantId !== project.merchantId))) throw new MomoError('NOT_FOUND')
    return env.TRANSACTIONS.getByName(operationId)
  }
  return {
    ledger: api,
    async accept(actor: Actor, key: string, command: Command, approval?: string): Promise<{ operationId: string }> {
      const identity = await commandIdentity({ applicationId: actor.applicationId, merchantId: actor.merchantId }, { ...command, idempotencyKey: key })
      // The coordinator derives the same ID, so a retry always reaches the same object.
      const id = uuidFrom(identity.key)
      return remote(env.TRANSACTIONS.getByName(id).accept(id, actor, key, command, approval))
    },
    async get(project: Project, operationId: string): ReturnType<ReturnType<typeof createCoordinator>['get']> {
      return remote((await existing(project, operationId)).get(project, operationId))
    },
    apiKey: async (id: string): Promise<ApiKey | undefined> => stub().apiKey(id),
    addBeneficiary: (...args: Parameters<Storage['addBeneficiary']>) => remote<void>(stub().addBeneficiary(...args)),
    /** Call this on a timer from outside workerd, in case the engine's own alarm is lost. */
    repair: (): Promise<void> => stub().repair(),
    /** Ask the provider again, or retry a posting that is in review. */
    async resume(project: Project, operationId: string): Promise<void> {
      return remote((await existing(project, operationId)).resume(operationId))
    },
    async resolve(...args: Parameters<ReturnType<typeof createCoordinator>['resolve']>): Promise<{ applied: boolean }> {
      return remote((await existing(args[0], args[1])).resolve(...args))
    },
    async notify(connectionId: string, incoming: Request): Promise<{ matched: boolean }> {
      const hint = await remote<{ connectionId: string; providerId: string }>(stub().verify(connectionId, incoming))
      const operationId = hint.connectionId === connectionId ? await stub().findRoute(connectionId, hint.providerId) : undefined
      if (operationId === undefined) return { matched: false }
      return remote((await existing(undefined, operationId)).notified(operationId, { providerId: hint.providerId, connectionId }))
    },
  }
}
