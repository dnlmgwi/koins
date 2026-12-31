import type { Balance, Command, Hold, Limits, LimitsUse, LimitsVersion, Line, Minor, Money, Payout, Project, Scope, Source, Totals, Wallet, WalletSpec } from '@momo/contracts'
import type { Evidence, Ledger, Operation, Posting, ProviderRequest } from '@momo/contracts/ports'
import { fromMinor, identifierSchema as id, MomoError, type MomoErrorCode, moneySchema, positiveMoneySchema } from '@momo/contracts/primitives'
import { previewAllocation } from '@momo/core/allocation'
import { parseCommand } from '@momo/core/identity'
import { z } from 'zod'

export type Account = { connectionId: string; currency: string } & (
  /** Cash at the provider, shared by every merchant on the connection. Debit increases it. */
  | { type: 'clearing' }
  /** Owed to the merchant. Credit increases it. */
  | (Project & { type: 'wallet'; walletId: string })
  /** Money the provider took that the merchant's wallets could not cover. Debit increases it. */
  | (Project & { type: 'deficit'; walletId: string })
)
export type Entry = { account: Account; direction: 'debit' | 'credit'; amount: Money }
export type Journal = Project & {
  id: string; operationId: string; effect: 'posted' | 'reversed' | 'recovered'; postedAt: string; entries: readonly Entry[]
  /** Provider fee charged, or returned by a reversal. Estimates need correction from a statement. */
  fee?: { amount: Money; basis: 'reported' | 'estimated' }
}
type Leg = { walletId: string; minor: bigint }
export type StoredHold = Operation & {
  id: string; status: Hold['status']; currency: string; legs: Leg[]; expiresAt: number; createdAt: number
  intent: string; command: Payout; attempt?: string; providerId?: string
  /** Released without proof of failure, so the money may still have gone. */
  abandoned?: true
}
export type StoredWallet = Project & Wallet & { minimum: bigint; spec: string }
/** A connected account belongs to one merchant. Pooled accounts are shared. */
export type LedgerSource = Source & { owner?: Project }

/** Every version is kept, with who set it. */
export type StoredLimits = Limits & { version: number; setBy: string; setAt: string }

export type StoredEffect = { fingerprint: string; intent: string; journal: Journal; result: Posting }
/**
 * Synchronous storage, so a method can never interleave with another. Returned records may be copies,
 * so every change is put back. atomic undoes all writes when its callback throws.
 */
export type LedgerStore = {
  atomic<T>(run: () => T): T
  wallets(tenant: string): StoredWallet[]
  wallet(tenant: string, id: string): StoredWallet | undefined
  putWallet(tenant: string, wallet: StoredWallet): void
  hold(id: string): StoredHold | undefined
  holdsFor(tenant: string, operationId: string): StoredHold[]
  /** Status held or in-flight as last stored. The ledger applies expiry. */
  openHolds(connectionId?: string): StoredHold[]
  putHold(tenant: string, hold: StoredHold): void
  /** Payout amounts of closed holds that were paid or abandoned, by when they were reserved. May be summed per quarter hour. */
  spent(tenant: string, since: number): { at: number; minor: bigint }[]
  /** The latest version. */
  limits(tenant: string): StoredLimits | undefined
  addLimits(tenant: string, limits: StoredLimits): void
  /** Signed projection, positive on the account's normal side. Rebuildable from journals. */
  balance(account: string): bigint
  putBalance(account: string, minor: bigint): void
  effect(key: string): StoredEffect | undefined
  putEffect(key: string, effect: StoredEffect): void
  /** One provider payment settles at most one operation. */
  hasAttempt(key: string): boolean
  putAttempt(key: string): void
  journals(tenant?: string): Journal[]
  addJournal(tenant: string, journal: Journal): void
}
/** What a closed hold counts towards spending limits. Open holds are counted separately. */
export const spentBy = (hold: StoredHold) => hold.status === 'captured' || hold.abandoned ? BigInt(hold.command.amount.minor) : undefined

/** For tests and examples. It validates before writing, so it needs no rollback. */
export function memoryStore(): LedgerStore {
  const wallets = new Map<string, StoredWallet>()
  const holds = new Map<string, StoredHold>()
  const balances = new Map<string, bigint>()
  const effects = new Map<string, StoredEffect>()
  const attempts = new Set<string>()
  const journals: Journal[] = []
  const limits = new Map<string, StoredLimits>()
  const tenant = (project: Project) => keyOf(project.applicationId, project.merchantId)
  return {
    atomic: run => run(),
    wallets: owner => [...wallets.values()].filter(w => tenant(w) === owner),
    wallet: (owner, walletId) => wallets.get(keyOf(owner, walletId)),
    putWallet: (owner, wallet) => { wallets.set(keyOf(owner, wallet.id), wallet) },
    hold: holdId => holds.get(holdId),
    holdsFor: (owner, operationId) => [...holds.values()].filter(h => tenant(h) === owner && h.operationId === operationId),
    openHolds: connectionId => [...holds.values()].filter(h => ['held', 'in-flight'].includes(h.status) && (connectionId === undefined || h.connectionId === connectionId)),
    putHold: (_, hold) => { holds.set(hold.id, hold) },
    spent: (owner, since) => [...holds.values()].filter(h => tenant(h) === owner && h.createdAt >= since)
      .flatMap(h => spentBy(h) === undefined ? [] : [{ at: h.createdAt, minor: BigInt(h.command.amount.minor) }]),
    limits: owner => limits.get(owner),
    addLimits: (owner, next) => { limits.set(owner, next) },
    balance: account => balances.get(account) ?? 0n,
    putBalance: (account, minor) => { balances.set(account, minor) },
    effect: key => effects.get(key),
    putEffect: (key, effect) => { effects.set(key, effect) },
    hasAttempt: key => attempts.has(key),
    putAttempt: key => { attempts.add(key) },
    journals: owner => owner === undefined ? journals : journals.filter(j => tenant(j) === owner),
    addJournal: (_, journal) => { journals.push(journal) },
  }
}

const projectSchema = z.object({ applicationId: id, merchantId: id })
const operationSchema = z.object({ applicationId: id, merchantId: id, operationId: id, planVersion: id, connectionId: id })
const walletSchema = z.object({
  applicationId: id, merchantId: id, key: id, currency: moneySchema.shape.currency,
  parentId: id.optional(), type: z.enum(['account', 'container', 'hybrid']), minimum: moneySchema.optional(),
})
const { currency: currencySchema, minor: minorSchema } = moneySchema.shape
const limitsSchema = z.strictObject({
  currency: currencySchema, timezone: z.string().max(64).refine(zone => {
    try { return Boolean(calendar(zone)(0)) } catch { return false }
  }),
  perPayout: minorSchema.optional(), approvalAbove: minorSchema.optional(), daily: minorSchema.optional(), weekly: minorSchema.optional(), monthly: minorSchema.optional(),
})
/** The longest period, with room for any time zone. */
const LIMIT_WINDOW_MS = 33 * 86_400_000

/** Swedish dates are written 2026-12-31. */
function calendar(timeZone: string) {
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  /** Two moments are in the same period when these match. */
  return (at: number) => {
    const daily = format.format(at)
    const date = new Date(`${daily}T00:00:00Z`)
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
    return { daily, weekly: date.toISOString().slice(0, 10), monthly: daily.slice(0, 7) }
  }
}

const legsSchema = z.array(z.object({ walletId: id, amount: positiveMoneySchema })).min(1)
  .refine(legs => new Set(legs.map(leg => leg.walletId)).size === legs.length)

function check(condition: unknown, code: MomoErrorCode): asserts condition {
  if (!condition) throw new MomoError(code)
}
/** One text key from several parts, without collisions. */
export const keyOf = (...parts: string[]) => JSON.stringify(parts)
const accountKey = (a: Account) => keyOf(a.type, a.connectionId, a.currency,
  ...(a.type === 'clearing' ? [] : [a.applicationId, a.merchantId]), ...(a.type === 'clearing' ? [] : [a.walletId]))
const sum = (values: Iterable<bigint>) => [...values].reduce((a, b) => a + b, 0n)
function least(a: bigint, b: bigint) {
  if (a < b) return a
  return b
}
const same = (a: Money, b: Money) => a.currency === b.currency && a.minor === b.minor

/** Validate and normalize, dropping attempt metadata so retries compare by financial intent. */
function normalize(command: Command, operationId: string) {
  const { idempotencyKey: _, authorizationId: __, ...intent } = parseCommand({ ...command, idempotencyKey: operationId })
  if (intent.kind === 'payout') delete intent.reservationId
  return intent as Command
}
function describe(request: ProviderRequest) {
  return JSON.stringify(Object.entries({ ...request, amount: `${request.amount.currency} ${request.amount.minor}` }).sort())
}

/**
 * The ledger rules, over any LedgerStore. The default store is memory and loses everything on exit.
 * Each method validates completely before its first write and never awaits in between.
 * It trusts its caller for authorization and for evidence obtained through Provider.status.
 */
export function createLedger(options: { sources: readonly LedgerSource[]; now?: () => number; store?: LedgerStore }) {
  const now = options.now ?? Date.now
  const sources = new Map(options.sources.map(({ owner, ...source }) => {
    check((source.mode === 'connected') === (owner !== undefined), 'INVALID_COMMAND')
    return [source.connectionId, { source, owner: owner && keyOf(owner.applicationId, owner.merchantId) }]
  }))
  const store = options.store ?? memoryStore()

  // --- wallets ---
  const tenant = (project: Project) => keyOf(project.applicationId, project.merchantId)
  const visible = (project: Project) => [...sources.values()]
    .filter(({ owner }) => owner === undefined || owner === tenant(project)).map(({ source }) => source)
  const connections = (project: Project) => visible(project).map(source => source.connectionId)
  function wallet(project: Project, walletId: string) {
    const found = store.wallet(tenant(project), walletId)
    check(found, 'NOT_FOUND')
    return found
  }
  const siblings = (project: Project) => store.wallets(tenant(project))
  function subtree(project: Project, rootId: string) {
    const all = siblings(project)
    const ids = new Set([rootId])
    // A Set iterates over members added during the loop.
    for (const parent of ids) for (const child of all) if (child.parentId === parent) ids.add(child.id)
    return ids
  }
  function ancestors(project: Project, walletId: string | undefined) {
    const ids = new Set<string>()
    for (let at = walletId; at !== undefined; at = wallet(project, at).parentId) ids.add(at)
    return ids
  }
  function direct(project: Project, walletId: string, currency: string) {
    const found = wallet(project, walletId)
    check(found.type !== 'container', 'INVALID_WALLET')
    check(found.currency === currency, 'CURRENCY_MISMATCH')
    return found
  }
  const publicWallet = ({ applicationId: _, merchantId: __, minimum: ___, spec: ____, ...rest }: StoredWallet): Wallet => rest

  // --- balances ---
  const balanceOf = (account: Account) => store.balance(accountKey(account))
  const save = (hold: StoredHold) => store.putHold(tenant(hold), hold)
  function status(hold: StoredHold): Hold['status'] {
    // Persist expiry once seen, so a clock stepping backwards cannot revive a replaced hold.
    if (hold.status === 'held' && hold.expiresAt <= now()) {
      hold.status = 'expired'
      save(hold)
    }
    return hold.status
  }
  const activeHolds = (connectionId?: string) => store.openHolds(connectionId).filter(hold => ['held', 'in-flight'].includes(status(hold)))
  const walletAccount = (project: Project, walletId: string, connectionId: string, currency: string): Account =>
    ({ type: 'wallet', applicationId: project.applicationId, merchantId: project.merchantId, walletId, connectionId, currency })
  const deficitAccount = ({ applicationId, merchantId, connectionId }: Project & { connectionId: string }, walletId: string, currency: string): Account =>
    ({ type: 'deficit', applicationId, merchantId, walletId, connectionId, currency })
  function reserved(project: Project, walletId: string, connectionId: string) {
    return sum(activeHolds(connectionId).filter(h => tenant(h) === tenant(project))
      .flatMap(h => h.legs).filter(leg => leg.walletId === walletId).map(leg => leg.minor))
  }
  function available(project: Project, walletId: string, connectionId: string, currency: string) {
    return balanceOf(walletAccount(project, walletId, connectionId, currency)) - reserved(project, walletId, connectionId)
  }
  /** What the merchant can spend on this connection after holds and its deficit. Negative when it owes the pool. */
  function coverage(operation: Operation, currency: string) {
    return sum(siblings(operation).filter(w => w.currency === currency)
      .map(w => available(operation, w.id, operation.connectionId, currency) - balanceOf(deficitAccount(operation, w.id, currency))))
  }
  function requireSpendable(project: Project, leg: Leg, connectionId: string, currency: string) {
    const { minimum } = direct(project, leg.walletId, currency)
    check(available(project, leg.walletId, connectionId, currency) - minimum >= leg.minor, 'INSUFFICIENT_FUNDS')
  }
  function totals(project: Project, ids: Iterable<string>, currency: string, connectionIds: readonly string[]): Totals {
    let posted = 0n
    let held = 0n
    for (const walletId of ids) for (const connectionId of connectionIds) {
      posted += balanceOf(walletAccount(project, walletId, connectionId, currency))
      held += reserved(project, walletId, connectionId)
    }
    return { posted: fromMinor(posted, currency), reserved: fromMinor(held, currency), available: fromMinor(posted - held, currency) }
  }

  // --- journals ---
  function record(operation: Operation, effect: Journal['effect'], entries: Entry[], fee?: Journal['fee']) {
    const signed = (e: Entry) => (e.direction === 'debit' ? 1n : -1n) * BigInt(e.amount.minor)
    check(entries.length > 1 && sum(entries.map(signed)) === 0n, 'INVALID_COMMAND')
    const next = new Map<string, bigint>()
    for (const entry of entries) {
      const key = accountKey(entry.account)
      const value = (next.get(key) ?? store.balance(key)) + (entry.account.type === 'wallet' ? -signed(entry) : signed(entry))
      check(entry.account.type !== 'wallet' || value >= 0n, 'INSUFFICIENT_FUNDS')
      if (value > 0n) fromMinor(value, entry.account.currency) // Enforce the storage bound.
      next.set(key, value)
    }
    const { applicationId, merchantId, operationId } = operation
    const journal: Journal = {
      id: crypto.randomUUID(), applicationId, merchantId, operationId, effect,
      postedAt: new Date(now()).toISOString(), entries, ...(fee ? { fee } : {}),
    }
    for (const [key, value] of next) store.putBalance(key, value)
    store.addJournal(tenant(operation), journal)
    return journal
  }

  function parseOperation(input: Operation) {
    const parsed = operationSchema.safeParse(input)
    check(parsed.success, 'INVALID_COMMAND')
    check(connections(parsed.data).includes(parsed.data.connectionId), 'NOT_FOUND')
    return parsed.data
  }
  function findHold(operation: Operation, holdId: string) {
    const hold = store.hold(holdId)
    check(hold && tenant(hold) === tenant(operation) && hold.operationId === operation.operationId &&
      hold.connectionId === operation.connectionId && hold.planVersion === operation.planVersion, 'NOT_FOUND')
    return hold
  }
  const holdsFor = (operation: Operation) => store.holdsFor(tenant(operation), operation.operationId)
  const publicHold = (hold: StoredHold): Hold => ({
    id: hold.id, status: status(hold), expiresAt: new Date(hold.expiresAt).toISOString(),
    legs: hold.legs.map(leg => ({
      walletId: leg.walletId, amount: fromMinor(leg.minor, hold.currency), connectionId: hold.connectionId,
    })),
  })
  /** Take from legs in their given order. */
  function take(legs: readonly Leg[], total: bigint): Leg[] {
    let left = total
    const taken = legs.map(({ walletId, minor }) => {
      const part = least(minor, left)
      left -= part
      return { walletId, minor: part }
    })
    check(left === 0n, 'EVIDENCE_MISMATCH')
    return taken.filter(leg => leg.minor > 0n)
  }

  /** Debit money that has already left. Take what is free and record the rest as a deficit. */
  function collect(operation: Operation, currency: string, legs: readonly Leg[], incoming = 0n) {
    let deficit = 0n
    const entries = legs.flatMap(({ walletId, minor }): Entry[] => {
      const part = least(available(operation, walletId, operation.connectionId, currency) + incoming, minor)
      const short = minor - part
      deficit += short
      return [
        ...(part > 0n ? [{ account: walletAccount(operation, walletId, operation.connectionId, currency), direction: 'debit' as const, amount: fromMinor(part, currency) }] : []),
        ...(short > 0n ? [{ account: deficitAccount(operation, walletId, currency), direction: 'debit' as const, amount: fromMinor(short, currency) }] : []),
      ]
    })
    return { entries, deficit }
  }

  /**
   * Each wallet repays its own deficit from money that is free, never from holds or other wallets.
   * Runs after every posting and release. The journal names the operation that freed the money.
   */
  function recover(operation: Operation) {
    for (const { id: walletId, currency } of siblings(operation)) {
      const owed = balanceOf(deficitAccount(operation, walletId, currency))
      const amount = least(owed, available(operation, walletId, operation.connectionId, currency))
      if (amount > 0n) record(operation, 'recovered', [
        { account: walletAccount(operation, walletId, operation.connectionId, currency), direction: 'debit', amount: fromMinor(amount, currency) },
        { account: deficitAccount(operation, walletId, currency), direction: 'credit', amount: fromMinor(amount, currency) },
      ])
    }
  }

  /** Selected wallets pay their named principal before any fee. Other scopes pay in leg order. */
  function payOrder(hold: StoredHold): Leg[] {
    const { funding } = hold.command
    if (funding.scope !== 'selected') return hold.legs
    const named = funding.legs.map(leg => ({ walletId: leg.walletId, minor: BigInt(leg.amount.minor) }))
    const headroom = hold.legs.map(({ walletId, minor }) =>
      ({ walletId, minor: minor - (named.find(leg => leg.walletId === walletId)?.minor ?? 0n) }))
    return [...named, ...headroom]
  }
  function walletEntries(hold: StoredHold, direction: Entry['direction'], total: bigint): Entry[] {
    const byWallet = new Map<string, bigint>()
    for (const { walletId, minor } of take(payOrder(hold), total)) byWallet.set(walletId, (byWallet.get(walletId) ?? 0n) + minor)
    return [...byWallet].map(([walletId, minor]) => ({
      account: walletAccount(hold, walletId, hold.connectionId, hold.currency), direction, amount: fromMinor(minor, hold.currency),
    }))
  }

  /**
   * Payout amounts by period, from the holds themselves, so there is no counter that could drift. A payout counts from
   * its reservation, in the period it was reserved, until it is proven not to have been sent.
   */
  function used(project: Project, timezone: string) {
    const periods = calendar(timezone)
    const today = periods(now())
    const total = { daily: 0n, weekly: 0n, monthly: 0n }
    const open = activeHolds().filter(h => tenant(h) === tenant(project)).map(h => ({ at: h.createdAt, minor: BigInt(h.command.amount.minor) }))
    for (const { at, minor } of [...open, ...store.spent(tenant(project), now() - LIMIT_WINDOW_MS)]) {
      const then = periods(at)
      for (const period of ['daily', 'weekly', 'monthly'] as const) if (then[period] === today[period]) total[period] += minor
    }
    return total
  }
  function checkLimits(project: Project, { currency, minor }: Money, approved: boolean) {
    const limits = store.limits(tenant(project))
    if (!limits) return
    // Another currency has no limit of its own, so it is refused instead of let through.
    check(limits.currency === currency, 'LIMIT_EXCEEDED')
    const amount = BigInt(minor)
    check(limits.perPayout === undefined || amount <= BigInt(limits.perPayout), 'LIMIT_EXCEEDED')
    check(approved || limits.approvalAbove === undefined || amount <= BigInt(limits.approvalAbove), 'APPROVAL_REQUIRED')
    const spent = used(project, limits.timezone)
    for (const period of ['daily', 'weekly', 'monthly'] as const) {
      const limit = limits[period]
      check(limit === undefined || spent[period] + amount <= BigInt(limit), 'LIMIT_EXCEEDED')
    }
  }

  /** Legs may only come from wallets the payout names. */
  function checkFunding(project: Project, command: Payout, legs: readonly Leg[]) {
    const { funding } = command
    const allowed = funding.scope === 'subtree' ? subtree(project, command.walletId)
      : new Set(funding.scope === 'direct' ? [command.walletId] : funding.legs.map(leg => leg.walletId))
    check(legs.every(leg => allowed.has(leg.walletId)), 'INVALID_WALLET')
    if (funding.scope !== 'selected') return
    for (const wanted of funding.legs) {
      const leg = legs.find(l => l.walletId === wanted.walletId)
      check(leg && leg.minor >= BigInt(wanted.amount.minor), 'INVALID_COMMAND')
    }
  }

  /** Evidence must describe this command on this connection, down to the exact amount. */
  function checkEvidence(operation: Operation, command: Command, evidence: Evidence | undefined, estimatedFee?: Money, feeWalletId?: string) {
    check(evidence?.request?.amount && evidence.observation?.amount, 'EVIDENCE_MISMATCH')
    const { request, observation } = evidence
    check((command.kind === 'collection' || command.kind === 'payout') && request.kind === command.kind &&
      ['paid', 'reversed'].includes(observation.outcome) && id.safeParse(request.providerId).success && observation.providerId === request.providerId &&
      request.connectionId === operation.connectionId && observation.connectionId === operation.connectionId &&
      same(request.amount, command.amount) && same(observation.amount, command.amount) &&
      request.reference === command.reference, 'EVIDENCE_MISMATCH')
    if (command.kind === 'collection') {
      check(request.kind === 'collection' && request.phone === command.phone.replace(/^\+/, '') &&
        (command.allowedConnectionIds?.includes(operation.connectionId) ?? true), 'EVIDENCE_MISMATCH')
    }
    // An unreported fee is unknown, not zero. The caller must supply its estimate.
    const stated = moneySchema.safeParse(observation.fee ?? estimatedFee)
    check(stated.success && stated.data.currency === command.amount.currency, 'EVIDENCE_MISMATCH')
    const fee = BigInt(stated.data.minor)
    check(command.kind === 'payout' || fee === 0n || (command.feeBearer === 'merchant' && feeWalletId !== undefined), 'EVIDENCE_MISMATCH')
    if (command.kind === 'collection' && feeWalletId !== undefined) direct(operation, feeWalletId, command.amount.currency)
    const feeBasis = observation.fee ? 'reported' as const : 'estimated' as const
    return { request, outcome: observation.outcome, fee, feeBasis, feeWalletId }
  }

  function internalEntries(operation: Operation, command: Command): Entry[] {
    check(command.kind === 'transfer' || command.kind === 'allocate', 'INVALID_COMMAND')
    check(command.connectionId === operation.connectionId, 'INVALID_COMMAND')
    const { currency } = command.amount
    requireSpendable(operation, { walletId: command.from, minor: BigInt(command.amount.minor) }, operation.connectionId, currency)
    const lines = command.kind === 'transfer' ? [{ walletId: command.to, amount: command.amount }]
      : previewAllocation(command.amount, command.allocation)
    return [{ account: walletAccount(operation, command.from, operation.connectionId, currency), direction: 'debit', amount: command.amount },
      ...credits(operation, lines, currency)]
  }
  function credits(operation: Operation, lines: readonly Line[], currency: string): Entry[] {
    return lines.map(({ walletId, amount }) => {
      direct(operation, walletId, currency)
      return { account: walletAccount(operation, walletId, operation.connectionId, currency), direction: 'credit', amount }
    })
  }

  const ledger: Ledger = {
    reserve: async input => store.atomic(() => {
      const operation = parseOperation(input)
      const command = normalize(input.command, operation.operationId)
      const parsedLegs = legsSchema.safeParse(input.legs)
      const expiresAt = Date.parse(input.expiresAt)
      check(command.kind === 'payout' && parsedLegs.success && Number.isFinite(expiresAt), 'INVALID_COMMAND')
      const { currency } = command.amount
      check(parsedLegs.data.every(leg => leg.amount.currency === currency), 'CURRENCY_MISMATCH')
      const legs = parsedLegs.data.map(leg => ({ walletId: leg.walletId, minor: BigInt(leg.amount.minor) }))
      const intent = JSON.stringify([command, legs.map(leg => [leg.walletId, `${leg.minor}`]), expiresAt])

      const related = holdsFor(operation)
      const replay = related.find(h => h.planVersion === operation.planVersion && h.connectionId === operation.connectionId)
      if (replay) {
        check(replay.intent === intent, 'CONFLICT')
        return publicHold(replay)
      }
      // A new plan or source needs every earlier hold for the operation to be finished and unspent.
      check(related.every(h => ['released', 'expired'].includes(status(h))), 'HOLD_STATE')
      check(!store.effect(keyOf(tenant(operation), operation.operationId, 'posted')), 'CONFLICT')
      check(expiresAt > now(), 'INVALID_COMMAND')
      check(command.funding.allowedConnectionIds?.includes(operation.connectionId) ?? true, 'INVALID_COMMAND')
      const total = sum(legs.map(leg => leg.minor))
      check(total === BigInt(command.amount.minor) + BigInt(command.maxFee.minor), 'INVALID_COMMAND')
      checkFunding(operation, command, legs)
      checkLimits(operation, command.amount, input.approved === true)
      for (const leg of legs) requireSpendable(operation, leg, operation.connectionId, currency)
      // Another merchant's deficit can leave the shared pool short of what wallets are owed.
      const pool = balanceOf({ type: 'clearing', connectionId: operation.connectionId, currency }) -
        sum(activeHolds(operation.connectionId).filter(h => h.currency === currency)
          .flatMap(h => h.legs).map(leg => leg.minor))
      check(pool >= total, 'INSUFFICIENT_FUNDS')

      // A merchant that owes the pool a deficit may only spend what covers it.
      check(coverage(operation, currency) >= total, 'INSUFFICIENT_FUNDS')

      const hold: StoredHold = { ...operation, id: crypto.randomUUID(), status: 'held', currency, legs, expiresAt, createdAt: now(), intent, command }
      save(hold)
      return publicHold(hold)
    }),

    transition: async input => store.atomic(() => {
      const operation = parseOperation(input)
      const hold = findHold(operation, input.holdId)
      if (input.to === 'in-flight') {
        const { request } = input
        const { command } = hold
        check(request?.kind === 'payout' && request.amount && id.safeParse(request.providerId).success &&
          request.connectionId === hold.connectionId && same(request.amount, command.amount) &&
          request.reference === command.reference && request.beneficiaryId === command.beneficiaryId, 'EVIDENCE_MISMATCH')
        const attempt = describe(request)
        if (hold.status === 'in-flight') {
          check(hold.attempt === attempt, 'CONFLICT')
          return publicHold(hold)
        }
        check(status(hold) === 'held', 'HOLD_STATE')
        // A reversal may have created a deficit since the reservation. Release the hold instead of sending.
        check(coverage(operation, hold.currency) >= 0n, 'INSUFFICIENT_FUNDS')
        // Another merchant's reversal may have drained the pool. Money already in flight has first claim on it.
        const inFlight = activeHolds(hold.connectionId).filter(h => h.status === 'in-flight' && h.currency === hold.currency)
        const cash = balanceOf({ type: 'clearing', connectionId: hold.connectionId, currency: hold.currency })
        check(cash - sum([...inFlight, hold].flatMap(h => h.legs).map(leg => leg.minor)) >= 0n, 'INSUFFICIENT_FUNDS')
        const attemptKey = keyOf(hold.connectionId, request.providerId)
        check(!store.hasAttempt(attemptKey), 'CONFLICT')
        store.putAttempt(attemptKey)
        Object.assign(hold, { status: 'in-flight', attempt, providerId: request.providerId })
        save(hold)
        return publicHold(hold)
      }
      check(input.to === 'released', 'INVALID_COMMAND')
      if (['released', 'expired'].includes(status(hold))) {
        recover(operation)
        return publicHold(hold)
      }
      if (hold.status === 'in-flight') {
        const { refusal } = input
        check(input.notSent === true || input.abandoned === true || refusal?.request?.amount && ['refused', 'failed'].includes(refusal.observation?.outcome) &&
          describe(refusal.request) === hold.attempt, 'EVIDENCE_MISMATCH')
      } else check(status(hold) === 'held', 'HOLD_STATE')
      if (hold.status === 'in-flight' && input.abandoned === true) hold.abandoned = true
      hold.status = 'released'
      save(hold)
      recover(operation)
      return publicHold(hold)
    }),

    post: async input => store.atomic(() => {
      const operation = parseOperation(input)
      const command = normalize(input.command, operation.operationId)
      const external = 'evidence' in input ? checkEvidence(operation, command, input.evidence, input.estimatedFee, 'feeWalletId' in input ? input.feeWalletId : undefined) : undefined
      const result = settle(operation, command, external, 'holdId' in input ? input.holdId : undefined, 'chargedFee' in input ? input.chargedFee : undefined)
      recover(operation)
      return result
    }),
  }

  function settle(operation: Operation, command: Command, external: ReturnType<typeof checkEvidence> | undefined, holdId?: string, chargedFee?: Money): Posting {
    const effect = external?.outcome === 'reversed' ? 'reversed' : 'posted'
    const effectKey = (name: Journal['effect']) => keyOf(tenant(operation), operation.operationId, name)
    const intent = JSON.stringify([command, operation.planVersion, operation.connectionId, external && describe(external.request), holdId, external?.feeWalletId])
    // The same fee has the same effect whether it was estimated or later reported.
    const fingerprint = JSON.stringify([intent, `${external?.fee}`])
    const done = store.effect(effectKey(effect))
    if (done) {
      check(done.fingerprint === fingerprint, 'CONFLICT')
      return structuredClone(done.result)
    }
    // An operation ID that already holds funds for a payout cannot also move money another way.
    check(command.kind === 'payout' || holdsFor(operation).length === 0, 'CONFLICT')

    const { currency } = command.amount
    const amount = BigInt(command.amount.minor)
    const cash = (direction: Entry['direction'], minor: bigint): Entry =>
      ({ account: { type: 'clearing', connectionId: operation.connectionId, currency }, direction, amount: fromMinor(minor, currency) })
    const finish = (entries: Entry[], deficit = 0n) => {
      const journal = record(operation, effect, entries, external && { amount: fromMinor(external.fee, currency), basis: external.feeBasis })
      const result: Posting = { journalId: journal.id, ...(deficit > 0n ? { deficit: fromMinor(deficit, currency) } : {}) }
      store.putEffect(effectKey(effect), { fingerprint, intent, journal, result })
      return structuredClone(result)
    }
    if (!external) return finish(internalEntries(operation, command))

    if (effect === 'reversed') {
      // A reversal proves the payment happened. If it was never seen as paid, post that first.
      if (!store.effect(effectKey('posted'))) {
        const charged = moneySchema.safeParse(chargedFee)
        check(charged.success && charged.data.currency === currency, 'EVIDENCE_MISMATCH')
        const fee = BigInt(charged.data.minor)
        // Check both steps before the first write.
        check(external.fee <= fee && (command.kind === 'payout' || fee === 0n || external.feeWalletId !== undefined), 'EVIDENCE_MISMATCH')
        settle(operation, command, { ...external, outcome: 'paid', fee, feeBasis: 'estimated' }, holdId)
      }
      const original = store.effect(effectKey('posted'))
      check(original?.intent === intent, 'CONFLICT')
      if (command.kind === 'payout') {
        const total = amount + external.fee
        const debited = sum(original.journal.entries.filter(e => e.direction === 'debit').map(e => BigInt(e.amount.minor)))
        check(holdId && total <= debited, 'EVIDENCE_MISMATCH')
        return finish([cash('debit', total), ...walletEntries(findHold(operation, holdId), 'credit', total)])
      }
      check(external.fee <= BigInt(original.journal.fee?.amount.minor ?? '0'), 'EVIDENCE_MISMATCH')
      const credited = original.journal.entries.flatMap(({ account, direction, amount: { minor } }) =>
        account.type === 'wallet' && direction === 'credit' ? [{ walletId: account.walletId, minor: BigInt(minor) }] : [])
      const { entries, deficit } = collect(operation, currency, credited)
      return finish([...entries, cash('credit', amount), ...(external.fee > 0n && external.feeWalletId !== undefined ? [cash('debit', external.fee), {
        account: walletAccount(operation, external.feeWalletId, operation.connectionId, currency),
        direction: 'credit' as const, amount: fromMinor(external.fee, currency),
      }] : [])], deficit)
    }

    if (command.kind === 'collection') {
      const attemptKey = keyOf(operation.connectionId, external.request.providerId)
      check(!store.hasAttempt(attemptKey), 'CONFLICT')
      // The fee is already gone, so a short fee wallet becomes a deficit instead of blocking the credit.
      const lines = previewAllocation(command.amount, command.allocation)
      // Count this collection's own credit when the fee wallet is also a destination.
      const incoming = BigInt(lines.find(l => l.walletId === external.feeWalletId)?.amount.minor ?? '0')
      const charged = external.fee > 0n && external.feeWalletId !== undefined
        ? collect(operation, currency, [{ walletId: external.feeWalletId, minor: external.fee }], incoming) : { entries: [], deficit: 0n }
      const result = finish([
        cash('debit', amount), ...credits(operation, lines, currency),
        ...charged.entries, ...(external.fee > 0n ? [cash('credit', external.fee)] : []),
      ], charged.deficit)
      store.putAttempt(attemptKey)
      return result
    }
    check(holdId, 'HOLD_STATE')
    const hold = findHold(operation, holdId)
    check(hold.status === 'in-flight', 'HOLD_STATE')
    check(hold.attempt === describe(external.request) && JSON.stringify(hold.command) === JSON.stringify(command), 'EVIDENCE_MISMATCH')
    const total = amount + external.fee
    const result = finish([...walletEntries(hold, 'debit', total), cash('credit', total)])
    hold.status = 'captured'
    save(hold)
    return result
  }

  return {
    ...ledger,

    /** Idempotent by key within the merchant. The minimum is protected from transfers and payouts. */
    createWallet: (project: Project, spec: WalletSpec & { minimum?: Money }): Wallet => store.atomic(() => {
      const parsed = walletSchema.safeParse({ ...spec, applicationId: project.applicationId, merchantId: project.merchantId })
      check(parsed.success, 'INVALID_WALLET')
      const { minimum, parentId, ...rest } = parsed.data
      check(!minimum || minimum.currency === rest.currency, 'CURRENCY_MISMATCH')
      const minor = BigInt(minimum?.minor ?? '0')
      const original = JSON.stringify([rest.type, rest.currency, parentId, `${minor}`])
      const existing = siblings(project).find(w => w.key === rest.key)
      if (existing) {
        // Compare the original request, so a replay still works after the wallet moves.
        check(existing.spec === original, 'CONFLICT')
        return publicWallet(existing)
      }
      if (parentId !== undefined) checkParent(project, parentId, rest.currency)
      const created: StoredWallet = {
        ...rest, ...(parentId === undefined ? {} : { parentId }), id: crypto.randomUUID(), hierarchyVersion: 1, minimum: minor, spec: original,
      }
      store.putWallet(tenant(project), created)
      return publicWallet(created)
    }),

    /** Replaces all limits. A repeat of the last change returns it, and a change based on an older version is refused. */
    setLimits: (project: Project, input: Limits, expectedVersion: number, setBy: string): LimitsVersion => store.atomic(() => {
      const owner = projectSchema.safeParse(project)
      const parsed = limitsSchema.safeParse(input)
      check(owner.success && parsed.success && Number.isSafeInteger(expectedVersion), 'INVALID_COMMAND')
      const current = store.limits(tenant(project))
      const text = ({ currency, timezone, perPayout, approvalAbove, daily, weekly, monthly }: { [K in keyof Limits]?: string | undefined }) => JSON.stringify([currency, timezone, perPayout, approvalAbove, daily, weekly, monthly])
      if (current && current.version === expectedVersion + 1 && current.setBy === setBy && text(current) === text(parsed.data)) return publicLimits(current)
      check((current?.version ?? 0) === expectedVersion, 'CONFLICT')
      const next: StoredLimits = { ...JSON.parse(JSON.stringify(parsed.data)), version: expectedVersion + 1, setBy, setAt: new Date(now()).toISOString() }
      store.addLimits(tenant(project), next)
      return publicLimits(next)
    }),
    limits: (project: Project): LimitsUse => limitsOf(project),

    moveWallet: (project: Project, walletId: string, parentId: string | undefined, expectedVersion: number): Wallet => store.atomic(() => {
      const target = wallet(project, walletId)
      check(target.hierarchyVersion === expectedVersion, 'CONFLICT')
      const inside = subtree(project, walletId)
      if (parentId !== undefined) {
        check(!inside.has(parentId), 'INVALID_WALLET')
        checkParent(project, parentId, target.currency)
      }
      const affected = new Set([...inside, ...ancestors(project, walletId), ...ancestors(project, parentId)])
      check(!activeHolds().some(h => tenant(h) === tenant(project) && h.legs.some(leg => affected.has(leg.walletId))), 'HOLD_STATE')
      if (parentId === undefined) delete target.parentId
      else target.parentId = parentId
      target.hierarchyVersion++
      store.putWallet(tenant(project), target)
      return publicWallet(target)
    }),

    /** Unfiltered. The gateway must restrict it to wallets the caller may see. */
    balance(project: Project, walletId: string): Balance {
      const { currency } = wallet(project, walletId)
      const tree = subtree(project, walletId)
      const all = connections(project)
      const below = [...tree].filter(item => item !== walletId)
      const observedAt = new Date(now()).toISOString()
      return {
        direct: totals(project, [walletId], currency, all),
        descendants: totals(project, below, currency, all),
        consolidated: totals(project, tree, currency, all),
        sources: visible(project).map(source => ({ ...source, ...totals(project, tree, currency, [source.connectionId]), observedAt })),
        visibility: 'full',
      }
    },

    /** Total for several subtrees, counting each wallet once when they overlap. */
    combined(project: Project, walletIds: readonly string[]): Totals {
      const first = walletIds[0]
      check(first !== undefined, 'NOT_FOUND')
      const { currency } = wallet(project, first)
      check(walletIds.every(item => wallet(project, item).currency === currency), 'CURRENCY_MISMATCH')
      return totals(project, new Set(walletIds.flatMap(item => [...subtree(project, item)])), currency, connections(project))
    },

    statement(project: Project, walletId: string, scope: Scope, cursor = '0', limit = 50) {
      const ids = subtree(project, wallet(project, walletId).id)
      if (scope === 'direct') { ids.clear(); ids.add(walletId) }
      if (scope === 'descendants') ids.delete(walletId)
      const start = Number(cursor)
      check(/^\d{1,15}$/.test(cursor) && Number.isSafeInteger(limit) && limit > 0, 'INVALID_COMMAND')
      // The cursor counts all of the merchant's entries, so moving wallets between pages skips nothing.
      const matches = store.journals(tenant(project))
        .flatMap(journal => journal.entries.map(entry => ({ ...entry, journalId: journal.id })))
        .flatMap(({ account, direction, amount, journalId }, at) => at >= start && account.type === 'wallet' && ids.has(account.walletId)
          ? [{ at, line: { walletId: account.walletId, amount: { ...amount }, journalId, connectionId: account.connectionId, direction } }] : [])
      const next = matches[limit]
      return { lines: matches.slice(0, limit).map(match => match.line), ...(next ? { next: `${next.at}` } : {}) }
    },

    wallet: (project: Project, walletId: string): Wallet => publicWallet(wallet(project, walletId)),

    /** What each wallet in the tree can spend on a connection, parents before children. */
    spendable(project: Project, rootId: string, connectionId: string): Line[] {
      const { currency } = wallet(project, rootId)
      return [...subtree(project, rootId)].map(walletId => {
        const free = available(project, walletId, connectionId, currency) - wallet(project, walletId).minimum
        return { walletId, amount: fromMinor(free > 0n ? free : 0n, currency) }
      })
    },

    /** Cash and holds on one connection across all merchants. For the coordinator, not for tenants. */
    pool(connectionId: string, currency: string) {
      const held = activeHolds(connectionId).filter(h => h.currency === currency)
      return { posted: balanceOf({ type: 'clearing', connectionId, currency }), reserved: sum(held.flatMap(h => h.legs).map(leg => leg.minor)) }
    },

    /** Wallets that still owe the pool. Use it for alerts and review. */
    deficits(project: Project): { walletId: string; connectionId: string; amount: Money }[] {
      return siblings(project).flatMap(({ id: walletId, currency }) => connections(project).flatMap(connectionId => {
        const owed = balanceOf(deficitAccount({ ...project, connectionId }, walletId, currency))
        return owed > 0n ? [{ walletId, connectionId, amount: fromMinor(owed, currency) }] : []
      }))
    },

    /** Copies for audit and rebuild checks. Posted journals cannot be changed through them. */
    journals: (): Journal[] => structuredClone(store.journals()),
  }

  function publicLimits({ setBy: _, setAt: __, ...rest }: StoredLimits): LimitsVersion { return rest }
  function limitsOf(project: Project): LimitsUse {
    const limits = store.limits(tenant(project))
    check(limits, 'NOT_FOUND')
    const spent = used(project, limits.timezone)
    const text = (minor: bigint): Minor => `${minor}`
    return { ...publicLimits(limits), used: { daily: text(spent.daily), weekly: text(spent.weekly), monthly: text(spent.monthly) } }
  }
  function checkParent(project: Project, parentId: string, currency: string) {
    const parent = wallet(project, parentId)
    check(parent.type !== 'account', 'INVALID_WALLET')
    check(parent.currency === currency, 'CURRENCY_MISMATCH')
  }
}
