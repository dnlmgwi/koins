import type { Allocation, Collection, Command, Distribution, LimitsUse, Line, Money, Payout, Project, Status, Transaction, Transfer, Wallet } from '@momo/contracts'
import type { Actor, Coordinator, Evidence, Ledger, Observation, Operation, Provider, ProviderRequest, Refusal, Scheduler } from '@momo/contracts/ports'
import { add, fromMinor, identifierSchema, MomoError, type MomoErrorCode } from '@momo/contracts/primitives'
import { previewAllocation } from '@momo/core/allocation'
import { quoteFee, type RateCard } from '@momo/core/fees'
import { commandIdentity, digest, parseCommand, uuidFrom } from '@momo/core/identity'
import type { LedgerSource } from '@momo/core/ledger'

export type Connection = {
  source: LedgerSource
  provider: Provider
  rates: RateCard
  /** Current provider balance. A connected account cannot pay out without it, because its owner may withdraw elsewhere. */
  balance?: (currency: string) => Promise<Money>
}
type External = Collection | Payout
type Plan = {
  version: string; connectionId: string; providerId: string; phone: string; network: string
  rateCard: string; estimatedFee: Money; feeWalletId?: string; legs: readonly Line[]; expiresAt: string
}
type Settled = Evidence['observation']
export type OperationRecord = Project & {
  id: string; fingerprint: string; principalId: string; createdAt: string
  command: External | Transfer | Distribution
  status: Status
  /** Resolved once, so later contact edits cannot redirect or strand the payment. */
  recipient?: { phone: string; network: string }
  /** Append-only. The last entry is current. */
  plans: Plan[]
  excluded: string[]
  sends: number; polls: number; sentAt?: number; nextAt?: number; notFound?: boolean
  /** Proof that the current plan did not execute. Saved before its hold is released. */
  refusal?: { proof: { refusal: Refusal } | { notSent: true } | { abandoned: true }; code: string; retry: boolean }
  settled?: Settled
  /** A callback arrived after the result was known. Ask the provider until it answers, and alert when this time passes. */
  watchUntil?: number
  journalId?: string; reversalId?: string; code?: string; abandonedAt?: number
  /** Goes up by one with every save. Shared storage must refuse a save that does not follow the stored one. */
  revision: number
  /** Who signed the payout off, when an approval was given. */
  approvedBy?: string
  interventions: { action: 'retry' | 'abandon'; principalId: string; reason: string; at: string }[]
}
export type Alert = Project & {
  type: 'review' | 'deficit' | 'fee-wallet-low' | 'late-payment' | 'stale-attempt'; operationId: string; connectionId?: string; amount?: Money
}
type Awaitable<T> = T | Promise<T>
/** A Map, or durable storage with the same methods. Records are copied in and out. A set must be durable once it resolves. */
export type OperationStore = {
  get(id: string): Awaitable<OperationRecord | undefined>
  set(id: string, op: OperationRecord): unknown
  values(): Awaitable<Iterable<OperationRecord>>
}
/** The ledger may live in another process, so its reads can be slightly old. Reserve decides. */
export type CoordinatorLedger = Ledger & {
  wallet(project: Project, walletId: string): Awaitable<Wallet>
  spendable(project: Project, rootId: string, connectionId: string): Awaitable<Line[]>
  /** Throws NOT_FOUND when the merchant has none. */
  limits(project: Project): Awaitable<LimitsUse>
  pool(connectionId: string, currency: string): Awaitable<{ posted: bigint; reserved: bigint }>
}

export type CoordinatorOptions = {
  ledger: CoordinatorLedger
  /** In priority order. Must match the ledger's sources. */
  connections: readonly Connection[]
  store?: OperationStore
  now?: () => number
  scheduler?: Scheduler
  resolveBeneficiary: (project: Project, beneficiaryId: string) => Promise<{ phone: string; network: string }>
  /** Prefer a network the customer confirmed. Provider prediction is only a suggestion. */
  resolveNetwork: (phone: string) => Promise<string>
  resolveTemplate?: (project: Project, templateId: string, version: number) => Promise<Allocation>
  /** The wallet that pays collection fees when the merchant bears them. */
  feeWallet?: (project: Project, connectionId: string) => string | undefined | Promise<string | undefined>
  /** Checks a new payout against its signed approval. Throws, or returns who approved it. Without this, approvals are refused. */
  approve?: (project: Project, key: string, command: Command, approval?: string) => Promise<string | undefined>
  onAlert?: (alert: Alert) => unknown
  /**
   * Send nothing, but keep checking payments already sent. Set it after restoring a backup until the
   * ledger matches provider statements, because the backup may lack payments that were made.
   */
  paused?: boolean
}

const HOLD_MS = 10 * 60_000
const REVIEW_AFTER_MS = 24 * 3_600_000
/** An operation that could not be sent within this time fails, so an outage cannot cause a surprise payment later. */
const SEND_WITHIN_MS = 3_600_000
/** Payments in review or abandoned are still checked, in case they arrive and the callback is missed. */
const RECHECK_MS = 6 * 3_600_000
const WATCH_ABANDONED_MS = 30 * 24 * 3_600_000
const WAKE_MS = 60_000
/** How often a paused operation looks again. */
const PAUSE_CHECK_MS = 5 * 60_000
/** Warn when the fee wallet covers fewer than this many payments like the last one. */
const FEE_RUNWAY = 10n

const external = (command: Command): command is External => command.kind === 'collection' || command.kind === 'payout'
const big = (value: Money) => BigInt(value.minor)
/** Callbacks and the ledger get only the tenant, never the whole record. */
const tenant = ({ applicationId, merchantId }: Project): Project => ({ applicationId, merchantId })

function check(condition: unknown, code: MomoErrorCode): asserts condition {
  if (!condition) throw new MomoError(code)
}

/**
 * Runs each operation as a persisted state machine. Every step is saved before the call it describes,
 * and after a send only the provider's status can settle it. The caller has already authenticated the
 * actor. Policies, approvals and budgets arrive in M08.
 * It serializes work per operation in process. Across processes, the store's revision check stops the slower one.
 */
export function createCoordinator(options: CoordinatorOptions) {
  const { ledger } = options
  const now = options.now ?? Date.now
  const store = options.store ?? new Map<string, OperationRecord>()
  const connections = new Map(options.connections.map(c => [c.source.connectionId, c]))
  const running = new Map<string, Promise<unknown>>()

  /** One piece of work at a time for each operation. */
  function exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (running.get(id) ?? Promise.resolve()).catch(() => undefined).then(work)
    running.set(id, next)
    return next.finally(() => { if (running.get(id) === next) running.delete(id) })
  }
  async function load(id: string) {
    const op = await store.get(id)
    check(op, 'NOT_FOUND')
    return structuredClone(op)
  }
  async function save(op: OperationRecord) {
    op.revision++
    await store.set(op.id, structuredClone(op))
  }
  function schedule(op: OperationRecord, delay: number) {
    op.nextAt = now() + delay
  }
  const backoff = (polls: number) => Math.min(5000 * 2 ** Math.min(polls, 20), 3_600_000)
  function alert(op: OperationRecord, type: Alert['type'], more: Partial<Alert> = {}) {
    try {
      const sent = options.onAlert?.({ applicationId: op.applicationId, merchantId: op.merchantId, operationId: op.id, type, ...more })
      Promise.resolve(sent).catch(() => undefined)
    } catch {
      // Alerting must never change a payment's outcome.
    }
  }
  async function toReview(op: OperationRecord, code: string) {
    op.status = 'review'
    op.code = code
    if (op.settled) delete op.nextAt
    else schedule(op, RECHECK_MS)
    alert(op, 'review') // Before the save, so a crash repeats an alert instead of losing it.
    await save(op)
  }
  async function fail(op: OperationRecord, code: string) {
    op.status = 'failed'
    op.code = code
    delete op.nextAt
    if (op.abandonedAt !== undefined) schedule(op, RECHECK_MS)
    await save(op)
  }

  function plan(op: OperationRecord): Plan {
    const current = op.plans.at(-1)
    check(current, 'NOT_FOUND')
    return current
  }
  function connection(id: string) {
    const found = connections.get(id)
    check(found, 'NOT_FOUND')
    return found
  }
  const scope = (op: OperationRecord, at: Plan): Operation => ({
    applicationId: op.applicationId, merchantId: op.merchantId, operationId: op.id, planVersion: at.version, connectionId: at.connectionId,
  })
  function request(op: OperationRecord, at: Plan): ProviderRequest {
    const { command } = op
    check(external(command), 'INVALID_COMMAND')
    const base = { providerId: at.providerId, connectionId: at.connectionId, amount: command.amount, reference: command.reference, phone: at.phone, network: at.network }
    return command.kind === 'collection' ? { ...base, kind: 'collection' } : { ...base, kind: 'payout', beneficiaryId: command.beneficiaryId }
  }

  // --- planning ---
  async function fundingLegs(op: OperationRecord, command: Payout, connectionId: string): Promise<Line[]> {
    const { funding, walletId } = command
    const total = add(command.amount, command.maxFee)
    if (funding.scope === 'direct') return [{ walletId, amount: total }]
    if (funding.scope === 'selected') {
      // The first selected wallet carries the fee ceiling.
      return funding.legs.map((leg, i) => i === 0 ? { ...leg, amount: add(leg.amount, command.maxFee) } : leg)
    }
    const tree = (await ledger.spendable(tenant(op), walletId, connectionId)).filter(leg => leg.amount.minor !== '0')
    const free = tree.reduce((sum, leg) => sum + big(leg.amount), 0n)
    check(free >= big(total), 'INSUFFICIENT_FUNDS')
    if (funding.order === 'proportional') {
      return [...previewAllocation(total, { kind: 'weighted', lines: tree.map(leg => ({ walletId: leg.walletId, weight: Number(leg.amount.minor) })) })]
    }
    let left = big(total)
    const legs: Line[] = []
    for (const leg of funding.order === 'parent-first' ? tree : tree.reverse()) {
      if (left === 0n) break
      let part = big(leg.amount)
      if (part > left) part = left
      legs.push({ walletId: leg.walletId, amount: fromMinor(part, total.currency) })
      left -= part
    }
    return legs
  }

  async function candidate(op: OperationRecord, command: External, to: { phone: string; network: string }, item: Connection) {
    const { source, provider, rates } = item
    const { connectionId } = source
    check((await provider.capabilities(source)).includes(command.kind), 'NOT_FOUND')
    const payer = command.kind === 'payout' || command.feeBearer === 'merchant'
    const estimatedFee = payer ? quoteFee(rates, { network: to.network, kind: command.kind, amount: command.amount }) : { ...command.amount, minor: '0' as const }
    let legs: Line[] = []
    let feeWalletId: string | undefined
    let available = 0n
    if (command.kind === 'payout') {
      check(big(estimatedFee) <= big(command.maxFee), 'FEE_TOO_HIGH')
      if (source.mode === 'connected') {
        check(item.balance, 'INSUFFICIENT_FUNDS')
        const actual = await item.balance(command.amount.currency)
        check(actual.currency === command.amount.currency, 'CURRENCY_MISMATCH')
        // In-flight payouts may already have left the provider balance. Counting them twice only errs toward refusing.
        const needed = big(add(command.amount, command.maxFee)) + (await ledger.pool(connectionId, command.amount.currency)).reserved
        check(big(actual) >= needed, 'INSUFFICIENT_FUNDS')
      }
      legs = await fundingLegs(op, command, connectionId)
      const wallets = command.funding.scope === 'subtree' ? undefined : new Set(legs.map(leg => leg.walletId))
      const roots = wallets ? [...wallets] : [command.walletId]
      const spendable = await Promise.all(roots.map(async id => (await ledger.spendable(tenant(op), id, connectionId))
        .filter(leg => !wallets || leg.walletId === id)))
      available = spendable.flat().reduce((sum, leg) => sum + big(leg.amount), 0n)
      check(available >= big(add(command.amount, command.maxFee)), 'INSUFFICIENT_FUNDS')
    } else if (big(estimatedFee) > 0n) {
      feeWalletId = await options.feeWallet?.(tenant(op), connectionId)
      check(feeWalletId, 'INVALID_WALLET')
      await destination(tenant(op), feeWalletId, command.amount.currency)
    }
    return { connectionId, rateCard: rates.version, estimatedFee, legs, available, ...(feeWalletId ? { feeWalletId } : {}) }
  }

  /** Freeze one source, provider ID, fee estimate and funding split. Throws a MomoError when none is eligible. */
  async function nextPlan(op: OperationRecord, command: External, to: { phone: string; network: string }): Promise<Plan> {
    const permitted = options.connections.filter(({ source }) => !op.excluded.includes(source.connectionId) &&
      (command.kind === 'payout' ? command.funding.allowedConnectionIds : command.allowedConnectionIds)?.includes(source.connectionId) !== false &&
      (!source.owner || (source.owner.applicationId === op.applicationId && source.owner.merchantId === op.merchantId)))
    let reason: MomoErrorCode = 'NOT_FOUND'
    let outage: unknown
    const eligible: Awaited<ReturnType<typeof candidate>>[] = []
    for (const item of permitted) {
      try {
        eligible.push(await candidate(op, command, to, item))
      } catch (error) {
        if (error instanceof MomoError) reason = error.code
        else outage = error
      }
    }
    const strategy = command.kind === 'payout' ? command.funding.strategy : undefined
    // Array.sort is stable, so ties keep the configured priority.
    if (strategy === 'cheapest') eligible.sort((a, b) => Number(big(a.estimatedFee) - big(b.estimatedFee)))
    if (strategy === 'highest-balance') eligible.sort((a, b) => Number(b.available - a.available))
    const [chosen] = eligible
    if (!chosen && outage !== undefined) throw outage // Nothing was sent, so it is safe to try again shortly.
    check(chosen, reason)
    const { available: _, ...quote } = chosen
    const version = `${op.plans.length + 1}`
    // Repeatable, so a replay after restoring a backup usually sends the same ID, which the provider ignores.
    // Restored balances can still choose another source or version, so restore with paused set.
    const providerId = uuidFrom(await digest(['momo:attempt:v1', op.id, version, quote.connectionId]))
    return { ...quote, ...to, version, providerId, expiresAt: new Date(now() + HOLD_MS).toISOString() }
  }

  async function destination(project: Project, walletId: string, currency: string) {
    const wallet = await ledger.wallet(project, walletId)
    check(wallet.type !== 'container', 'INVALID_WALLET')
    check(wallet.currency === currency, 'CURRENCY_MISMATCH')
  }
  /** Resolve templates and rounding now, so later edits cannot change where money lands. */
  async function freeze<T extends Collection | Distribution>(project: Project, command: T): Promise<T> {
    let { allocation } = command
    if (allocation.kind === 'template') {
      check(options.resolveTemplate, 'TEMPLATE_UNRESOLVED')
      allocation = await options.resolveTemplate(project, allocation.templateId, allocation.version)
    }
    const lines = previewAllocation(command.amount, allocation)
    for (const line of lines) await destination(project, line.walletId, command.amount.currency)
    return { ...command, allocation: { kind: 'fixed', lines } }
  }

  // --- execution ---
  async function reserve(op: OperationRecord, command: Payout, at: Plan) {
    const operation = scope(op, at)
    let hold: Awaited<ReturnType<typeof ledger.reserve>>
    try {
      hold = await ledger.reserve({ ...operation, command, legs: at.legs, expiresAt: at.expiresAt, approved: op.approvedBy !== undefined })
    } catch (error) {
      // An existing hold would have been returned, so an expired plan was never reserved. Plan again.
      if (error instanceof MomoError && now() >= Date.parse(at.expiresAt)) return false
      throw error
    }
    if (hold.status !== 'held' && hold.status !== 'in-flight') return false
    try {
      await ledger.transition({ ...operation, holdId: hold.id, to: 'in-flight', request: request(op, at) })
    } catch (error) {
      // Claim no proof. Another engine may have dispatched this hold meanwhile, and then it must stay.
      if (error instanceof MomoError) await ledger.transition({ ...operation, holdId: hold.id, to: 'released' })
      if (error instanceof MomoError && error.code === 'HOLD_STATE') return false
      throw error
    }
    return true
  }
  async function holdId(op: OperationRecord, at: Plan) {
    const { command } = op
    if (command.kind !== 'payout') return undefined
    // Replays the original reservation, which returns the same hold in any state.
    return (await ledger.reserve({ ...scope(op, at), command, legs: at.legs, expiresAt: at.expiresAt, approved: op.approvedBy !== undefined })).id
  }

  /** Record what the provider said. Returns true when there is something to act on now. */
  async function observe(op: OperationRecord, observation: Observation, from: 'first-send' | 'resend' | 'status'): Promise<boolean> {
    delete op.notFound
    switch (observation.outcome) {
      case 'paid':
      case 'reversed':
        op.settled = observation
        op.status = 'posting'
        schedule(op, 0)
        await save(op)
        return true
      case 'refused':
      case 'failed':
        // A refused resend says nothing about the first send.
        if (from !== 'resend') {
          op.refusal = {
            proof: { refusal: { request: request(op, plan(op)), observation } }, code: observation.code,
            // Another source may be tried only when the provider refused to take the payment at all.
            retry: from === 'first-send' && observation.outcome === 'refused' && op.command.kind === 'payout',
          }
          schedule(op, 0)
          await save(op)
          return true
        }
        break
      case 'unknown':
        op.notFound = observation.reason === 'not-found'
    }
    if (now() - (op.sentAt ?? 0) >= REVIEW_AFTER_MS) {
      if (op.status !== 'review') await toReview(op, op.notFound ? 'NOT_FOUND_AT_PROVIDER' : 'UNRESOLVED')
      else {
        schedule(op, RECHECK_MS)
        await save(op)
      }
      return false
    }
    op.status = observation.outcome === 'pending' ? 'processing' : 'unknown'
    schedule(op, backoff(op.polls++))
    await save(op)
    return false
  }

  /**
   * Only the sender sees a first refusal, and a lookup cannot repeat it. If another engine saved the
   * operation during the send, apply the refusal to that copy, as long as it is still the same attempt.
   */
  async function saveRefusal(op: OperationRecord, apply: (op: OperationRecord) => Promise<unknown>) {
    const { sends, plans: { length } } = op
    for (let tries = 5, latest = op; ; tries--) {
      try {
        await apply(latest)
        return
      } catch (error) {
        latest = await load(op.id)
        const same = latest.sends === sends && latest.plans.length === length && !latest.settled && !latest.refusal &&
          ['submitting', 'processing', 'unknown'].includes(latest.status)
        if (!same || tries === 0) throw error
      }
    }
  }

  async function send(op: OperationRecord): Promise<void> {
    const at = plan(op)
    op.status = 'submitting'
    delete op.code
    op.sends++
    op.polls = 0
    op.sentAt = now()
    schedule(op, 0)
    await save(op) // From here on a restart must ask for status, never send again.
    const first = op.sends === 1
    let observation: Observation
    try {
      observation = await connection(at.connectionId).provider.submit(request(op, at))
    } catch {
      if (!first) {
        await observe(op, { outcome: 'unknown' }, 'resend')
        return
      }
      return saveRefusal(op, latest => {
        latest.refusal = { proof: { notSent: true }, code: 'NOT_SENT', retry: latest.command.kind === 'payout' }
        schedule(latest, 0)
        return save(latest)
      })
    }
    // Only a lookup may confirm a payment, so ask straight away.
    if (observation.outcome === 'paid' || observation.outcome === 'reversed') {
      op.status = 'processing'
      schedule(op, 0)
      return await save(op)
    }
    if (first && (observation.outcome === 'refused' || observation.outcome === 'failed')) {
      return saveRefusal(op, latest => observe(latest, observation, 'first-send'))
    }
    await observe(op, observation, first ? 'first-send' : 'resend')
  }

  async function post(op: OperationRecord) {
    const { command, settled } = op
    if (!external(command)) {
      const { journalId } = await ledger.post({
        applicationId: op.applicationId, merchantId: op.merchantId, operationId: op.id, planVersion: '1', connectionId: command.connectionId, command,
      })
      op.journalId = journalId
      op.status = 'completed'
      delete op.nextAt
      return await save(op)
    }
    check(settled, 'EVIDENCE_MISMATCH')
    const at = plan(op)
    const reversed = settled.outcome === 'reversed'
    const zero = { ...at.estimatedFee, minor: '0' as const }
    const shared = {
      ...scope(op, at), evidence: { request: request(op, at), observation: settled },
      // An unreported returned fee is taken as none returned.
      estimatedFee: reversed ? zero : at.estimatedFee, ...(reversed ? { chargedFee: at.estimatedFee } : {}),
    }
    const hold = await holdId(op, at)
    const posting = command.kind === 'payout'
      ? await ledger.post({ ...shared, command, holdId: hold ?? '' })
      : await ledger.post({ ...shared, command, ...(at.feeWalletId ? { feeWalletId: at.feeWalletId } : {}) })
    if (reversed) op.reversalId = posting.journalId
    else op.journalId = posting.journalId
    op.status = reversed ? 'reversed' : 'completed'
    delete op.nextAt
    if (reversed) delete op.watchUntil
    else if (op.watchUntil !== undefined) schedule(op, 0)
    delete op.code
    const where = { connectionId: at.connectionId }
    if (posting.deficit) alert(op, 'deficit', { ...where, amount: posting.deficit })
    if (at.feeWalletId && !reversed) {
      const free = (await ledger.spendable(tenant(op), at.feeWalletId, at.connectionId))[0]?.amount
      if (free && big(free) < big(at.estimatedFee) * FEE_RUNWAY) alert(op, 'fee-wallet-low', { ...where, amount: free })
    }
    await save(op)
  }

  /** Keep asking until the provider answers. A person is told each day that it has not. */
  function keepWatching(op: OperationRecord) {
    if (now() < (op.watchUntil ?? 0)) return schedule(op, backoff(op.polls++))
    op.watchUntil = now() + REVIEW_AFTER_MS
    schedule(op, RECHECK_MS)
    alert(op, 'review')
  }
  const stale = (op: OperationRecord) => now() - Date.parse(op.createdAt) >= SEND_WITHIN_MS

  /** Advance one step. Returns false when there is nothing to do now. */
  async function step(op: OperationRecord, forced: boolean): Promise<boolean> {
    const { command } = op
    const planned = op.plans.at(-1)?.connectionId
    // A mistake in the configuration, not an answer about the payment. Retry until the connection is back.
    if (planned !== undefined && !connections.has(planned)) throw Error('The connection of this operation is not configured')
    if (op.refusal) {
      const { proof, code, retry } = op.refusal
      const at = plan(op)
      const id = await holdId(op, at)
      if (id) await ledger.transition({ ...scope(op, at), holdId: id, to: 'released', ...proof })
      delete op.refusal
      op.code = code
      if (!retry) { await fail(op, code); return false }
      op.excluded.push(at.connectionId)
      op.sends = 0
      op.status = 'created'
      await save(op)
      return true
    }
    if (options.paused && external(command) && (op.status === 'created' || op.status === 'reserving')) {
      schedule(op, PAUSE_CHECK_MS)
      await save(op)
      return false
    }
    switch (op.status) {
      case 'created': {
        if (!external(command)) {
          op.status = 'posting'
          await save(op)
          return true
        }
        if (stale(op)) {
          await fail(op, op.code ?? 'EXPIRED')
          return false
        }
        try {
          if (!op.recipient) {
            const phone = command.kind === 'collection' ? command.phone.replace(/^\+/, '') : ''
            op.recipient = command.kind === 'payout' ? await options.resolveBeneficiary(tenant(op), command.beneficiaryId)
              : { phone, network: await options.resolveNetwork(phone) }
            await save(op)
          }
          const next = await nextPlan(op, command, op.recipient)
          op.plans.push(next)
        } catch (error) {
          if (!(error instanceof MomoError)) {
            if (now() - Date.parse(op.createdAt) < HOLD_MS) throw error
            await fail(op, 'UNAVAILABLE') // Do not surprise a customer with a stale request.
            return false
          }
          await fail(op, op.code ?? error.code) // Prefer the provider's refusal over "no source left".
          return false
        }
        op.status = 'reserving'
        await save(op)
        return true
      }
      case 'reserving':
        if (command.kind === 'payout') {
          try {
            if (!await reserve(op, command, plan(op))) {
              op.status = 'created' // The hold expired unsent. Plan again, including this source.
              await save(op)
              return true
            }
          } catch (error) {
            if (!(error instanceof MomoError)) throw error
            op.code = error.code
            op.excluded.push(plan(op).connectionId)
            op.status = 'created'
            await save(op)
            return true
          }
        }
        if (stale(op)) {
          op.refusal = { proof: { notSent: true }, code: 'EXPIRED', retry: false }
          await save(op)
          return true
        }
        await send(op)
        return true
      case 'posting':
        try {
          await post(op)
        } catch (error) {
          if (!(error instanceof MomoError)) throw error
          // An internal move that is refused changed nothing. External money already moved, so a person must look.
          if (external(command)) await toReview(op, error.code)
          else await fail(op, error.code)
        }
        // Posting changed the record, so read it again. A callback may still be waiting for its check.
        return (await load(op.id)).status === 'completed' && op.watchUntil !== undefined
      case 'submitting':
      case 'processing':
      case 'unknown':
        break
      case 'review':
        if (op.settled && (forced || op.watchUntil !== undefined)) {
          op.status = 'posting'
          schedule(op, 0)
          await save(op)
          return true
        }
        if (op.settled) return false
        break
      case 'completed':
      case 'failed':
        // A finished payment is only rechecked on request, for reversals and late arrivals.
        if (!external(command) || (op.status === 'failed' ? op.abandonedAt === undefined : !forced && op.watchUntil === undefined)) return false
        break
      default:
        return false
    }
    if (!forced && (op.nextAt ?? 0) > now()) return false
    const at = plan(op)
    const observation = await connection(at.connectionId).provider.status(request(op, at))
    if (op.status === 'completed' && observation.outcome !== 'reversed') {
      if (op.watchUntil === undefined) return false
      if (observation.outcome === 'unknown') keepWatching(op)
      else {
        delete op.watchUntil
        delete op.nextAt
      }
      await save(op)
      return false
    }
    if (op.status === 'failed') {
      if (observation.outcome !== 'paid' && observation.outcome !== 'reversed') {
        if (now() - (op.abandonedAt ?? 0) < WATCH_ABANDONED_MS) schedule(op, RECHECK_MS)
        else delete op.nextAt
        await save(op)
        return false
      }
      op.settled = observation
      alert(op, 'late-payment', { connectionId: at.connectionId })
      await toReview(op, 'LATE_PAYMENT')
      return false
    }
    return observe(op, observation, 'status')
  }

  async function drive(id: string, forced: boolean, notified: boolean) {
    // Arm a wake-up before any work, so a crash during a provider call is still picked up.
    await options.scheduler?.wakeAt(new Date(now() + WAKE_MS).toISOString())
    if (notified) {
      const op = await load(id)
      if (op.settled && op.status !== 'reversed') {
        op.watchUntil = now() + REVIEW_AFTER_MS
        op.polls = 0
        schedule(op, 0)
        await save(op)
      }
    }
    try {
      while (await step(await load(id), forced)) forced = false
    } catch (error) {
      // Keep the saved state and try again later. Every step is safe to repeat.
      const op = await load(id)
      const waiting = ['submitting', 'processing', 'unknown', ...(op.settled ? ['posting'] : [])].includes(op.status) && !op.refusal
      if (waiting && now() - (op.sentAt ?? 0) >= REVIEW_AFTER_MS) await toReview(op, 'UNRESOLVED')
      else if (op.status === 'completed' && op.watchUntil !== undefined) {
        keepWatching(op)
        await save(op)
      } else if (op.nextAt !== undefined) {
        schedule(op, op.status === 'review' || op.status === 'failed' ? RECHECK_MS : backoff(op.polls++))
        await save(op)
      }
      throw error
    } finally {
      const { nextAt } = await load(id)
      if (nextAt !== undefined) await options.scheduler?.wakeAt(new Date(nextAt).toISOString())
    }
  }
  function run(id: string, forced: boolean, notified = false): Promise<void> {
    return exclusive(id, () => drive(id, forced, notified))
  }

  const coordinator: Coordinator = {
    /** Register the command once and return. Call resume, or let runDue pick it up. */
    async accept(actor: Actor, key: string, input: Command, approval?: string) {
      const project = { applicationId: actor.applicationId, merchantId: actor.merchantId }
      check(identifierSchema.safeParse(actor.principalId).success, 'INVALID_COMMAND')
      const identity = await commandIdentity(project, { ...input, idempotencyKey: key })
      // Deriving the ID from the tenant and key makes registration one write. A crash cannot leave
      // a saved operation that a retry fails to find and then duplicates.
      const id = uuidFrom(identity.key)
      const replay = async () => {
        const found = await store.get(id)
        if (!found) return undefined
        check(found.fingerprint === identity.fingerprint, 'CONFLICT')
        return { operationId: id }
      }
      const earlier = await replay()
      if (earlier) {
        // The first call may have been cut off before its wake-up was armed.
        const { nextAt } = await load(id)
        if (nextAt !== undefined) await options.scheduler?.wakeAt(new Date(nextAt).toISOString())
        return earlier
      }

      check(!options.paused || !external(input), 'PAUSED')
      const { idempotencyKey: _, ...parsed } = parseCommand({ ...input, idempotencyKey: key })
      const command = parsed as Command
      check(command.kind !== 'refund' && command.kind !== 'settlement', 'UNSUPPORTED')
      check(command.kind !== 'payout' || (command.reservationId === undefined && command.funding.strategy !== 'fastest'), 'UNSUPPORTED')
      const frozen = command.kind === 'collection' || command.kind === 'allocate' ? await freeze(project, command) : command
      if (frozen.kind === 'payout') await ledger.wallet(project, frozen.walletId)

      check(approval === undefined || options.approve, 'APPROVAL_INVALID')
      const approvedBy = await options.approve?.(project, key, command, approval)

      const raced = await exclusive(id, async () => {
        const found = await replay()
        if (!found) await save({
          ...project, id, fingerprint: identity.fingerprint, principalId: actor.principalId, createdAt: new Date(now()).toISOString(), revision: 0,
          command: frozen, status: 'created', plans: [], excluded: [], sends: 0, polls: 0, nextAt: now(), interventions: [],
          ...(approvedBy === undefined ? {} : { approvedBy }),
        })
        return found
      })
      if (raced) return raced
      await options.scheduler?.wakeAt(new Date(now()).toISOString())
      return { operationId: id }
    },

    /** Internal, with no tenant check. Advance as far as possible. On an operation in review or finished, ask the provider again. */
    resume: operationId => run(operationId, true),
  }

  return {
    ...coordinator,

    /** Work through everything due. One failing operation does not stop the others. */
    async runDue() {
      const due = [...await store.values()].filter(op => op.nextAt !== undefined && op.nextAt <= now()).map(op => op.id)
      const results = await Promise.allSettled(due.map(id => run(id, false)))
      return { ran: due.length, errors: results.filter(result => result.status === 'rejected').length }
    },

    /** Verify a provider callback, then look the payment up. The callback itself never decides an outcome. */
    async notify(connectionId: string, incoming: Request): Promise<{ matched: boolean }> {
      const hint = await connection(connectionId).provider.verifyNotification(incoming)
      return hint.connectionId === connectionId ? this.notified(hint) : { matched: false }
    },

    /** The same for a hint that was already verified, by whatever routed it here. */
    async notified(hint: { providerId: string; connectionId: string }): Promise<{ matched: boolean }> {
      const op = [...await store.values()].find(item => item.plans.some(p => p.providerId === hint.providerId && p.connectionId === hint.connectionId))
      if (!op) return { matched: false }
      if (plan(op).providerId === hint.providerId) await run(op.id, true, true)
      else alert(op, 'stale-attempt', { connectionId: hint.connectionId })
      return { matched: true }
    },

    /**
     * A person's decision on a payment the provider cannot find after a day. The provider is asked again first,
     * and the decision applies only if it still has no record. Retry sends the same provider ID again.
     * Abandon releases the hold and accepts the risk that it arrives later.
     */
    async resolve(project: Project, operationId: string, decision: { action: 'retry' | 'abandon'; principalId: string; reason: string }): Promise<{ applied: boolean }> {
      const apply = async () => {
        const op = await load(operationId)
        check(op.applicationId === project.applicationId && op.merchantId === project.merchantId, 'NOT_FOUND')
        // An earlier decision that is still being carried out must finish first.
        check(!options.paused, 'PAUSED')
        check(op.status === 'review' && op.notFound && !op.settled && !op.refusal, 'CONFLICT')
        check(decision.reason.trim() && identifierSchema.safeParse(decision.principalId).success, 'INVALID_COMMAND')
        const at = plan(op)
        const latest = await connection(at.connectionId).provider.status(request(op, at))
        if (latest.outcome !== 'unknown' || latest.reason !== 'not-found') {
          await observe(op, latest, 'status')
          return false
        }
        const { action, principalId, reason } = decision
        if (action === 'retry' && op.command.kind === 'payout') {
          // This may be the first time it really goes out, so a limit lowered since then stops it.
          const limits = await (async () => ledger.limits(tenant(op)))().catch(error => {
            if (error instanceof MomoError && error.code === 'NOT_FOUND') return undefined
            throw error
          })
          check(limits?.perPayout === undefined || big(op.command.amount) <= BigInt(limits.perPayout), 'LIMIT_EXCEEDED')
        }
        op.interventions.push({ action, principalId, reason, at: new Date(now()).toISOString() })
        if (action === 'retry') {
          await send(op)
          return true
        }
        op.abandonedAt = now()
        op.refusal = { proof: { abandoned: true }, code: 'ABANDONED', retry: false }
        schedule(op, 0)
        await save(op)
        return true
      }
      const applied = await exclusive(operationId, apply)
      await run(operationId, false)
      return { applied }
    },

    async get(project: Project, operationId: string): Promise<Transaction & { code?: string }> {
      const op = await load(operationId)
      check(op.applicationId === project.applicationId && op.merchantId === project.merchantId, 'NOT_FOUND')
      const { command } = op
      const connectionId = external(command) ? op.plans.at(-1)?.connectionId : command.connectionId
      return {
        applicationId: op.applicationId, merchantId: op.merchantId, id: op.id, kind: command.kind, status: op.status,
        amount: command.amount, planVersion: op.plans.at(-1)?.version ?? '1',
        ...(external(command) ? { reference: command.reference } : {}), ...(connectionId ? { connectionId } : {}),
        ...(op.journalId ? { journalId: op.journalId } : {}), ...(op.code ? { code: op.code } : {}),
      }
    },
  }
}
