/** Proposed @momo/sdk exports. Untrusted inputs require runtime validation. */
export type Minor = `${bigint}`
export type Money = Readonly<{ currency: string; minor: Minor }>
export type Write = { idempotencyKey: string; authorizationId?: string }
export type Project = { applicationId: string; merchantId: string }
export type Source = { connectionId: string; provider: string; mode: 'pooled' | 'connected' }
export type Scope = 'direct' | 'descendants' | 'subtree'
export type Totals = { posted: Money; reserved: Money; available: Money }
export type Balance = {
  direct: Totals; descendants: Totals; consolidated: Totals
  sources: readonly (Source & Totals & { observedAt: string })[]
  visibility: 'full' | 'authorized-subtotal'
}
export type WalletSpec = {
  key: string; currency: string; parentId?: string
  type: 'account' | 'container' | 'hybrid'
}
export type Wallet = WalletSpec & { id: string; hierarchyVersion: number }
export type Line = { walletId: string; amount: Money }
export type Allocation =
  | { kind: 'fixed'; lines: readonly Line[]; remainderWalletId?: string }
  | { kind: 'percentage'; lines: readonly { walletId: string; basisPoints: number }[]; remainderWalletId?: string }
  | { kind: 'weighted'; lines: readonly { walletId: string; weight: number }[] }
  | { kind: 'waterfall'; caps: readonly Line[]; remainderWalletId: string }
  | { kind: 'template'; templateId: string; version: number }
export type Funding = {
  allowedConnectionIds?: readonly string[]
  strategy?: 'priority' | 'cheapest' | 'highest-balance' | 'fastest'
} & (
  | { scope: 'direct' }
  | { scope: 'selected'; legs: readonly Line[] }
  | { scope: 'subtree'; order: 'parent-first' | 'children-first' | 'proportional' }
)
export type Collection = {
  kind: 'collection'; amount: Money; phone: string; reference: string
  allocation: Allocation; allowedConnectionIds?: readonly string[]
  feeBearer: 'customer' | 'merchant'; onMismatch: 'review'
}
export type Payout = {
  kind: 'payout'; walletId: string; amount: Money; beneficiaryId: string
  reference: string; funding: Funding; maxFee: Money; reservationId?: string
}
export type Transfer = { kind: 'transfer'; from: string; to: string; amount: Money; connectionId: string }
export type Distribution = { kind: 'allocate'; from: string; amount: Money; allocation: Allocation; connectionId: string }
export type Refund = { kind: 'refund'; originalId: string; amount: Money; reference: string }
export type Settlement = { kind: 'settlement'; walletId: string; beneficiaryId: string; amount: Money; maxFee: Money }
export type Command = Collection | Payout | Transfer | Distribution | Refund | Settlement
export type Decision =
  | { result: 'deny'; reasons: readonly string[] }
  | { result: 'approve-required'; requirements: readonly ApprovalRule[] }
  | { result: 'allow' }
export type Preview = {
  decision: Decision; policyVersion: string; fee?: Money
  candidates: readonly { connectionId: string; eligible: boolean; reasons: readonly string[] }[]
}
export type Status = 'created' | 'awaiting-approval' | 'reserving' | 'submitting' |
  'processing' | 'unknown' | 'confirmed' | 'posting' | 'completed' | 'failed' |
  'rejected' | 'review' | 'reversed' | 'partially-completed'
export type Transaction = Project & {
  id: string; kind: Command['kind']; status: Status; amount: Money
  reference?: string; connectionId?: string; journalId?: string; planVersion: string
}
export type Hold = {
  id: string; status: 'held' | 'in-flight' | 'captured' | 'released' | 'expired'
  legs: readonly (Line & { connectionId: string })[]; expiresAt: string
}
export type ApprovalRule =
  | { mode: 'native'; count: number; excludeRequester: true }
  | { mode: 'external'; issuer: string }
export type Budget = {
  limit: Money; timezone: string; scope: 'direct' | 'subtree'
  period: 'weekly' | 'monthly' | 'lifetime' | { rollingDays: number }
  rolloverCap?: Money
}
export type Policy = {
  maxPerTransaction?: Money; minimumBalance?: Money
  allowAncestorSpending?: boolean; allowSiblingTransfers?: boolean
  allowedConnectionIds?: readonly string[]
  approvals?: readonly { above: Money; require: readonly ApprovalRule[] }[]
  reserveWhen?: 'before-approval' | 'after-approval'
}
/**
 * What one merchant may pay out across all its wallets, by payout amount without fees. Days, Monday weeks and
 * months follow the time zone. Zero stops payouts. Without any limits set, payouts are not limited.
 * A payout above approvalAbove needs a signed approval. Zero means every payout does.
 */
export type Limits = { currency: string; timezone: string; perPayout?: Minor; approvalAbove?: Minor; daily?: Minor; weekly?: Minor; monthly?: Minor }
export type LimitsVersion = Limits & { version: number }
export type LimitsUse = LimitsVersion & { used: { daily: Minor; weekly: Minor; monthly: Minor } }
export type Permission = Command['kind'] | 'read' | 'approve' | 'reserve' |
  'wallet.manage' | 'beneficiary.manage' | 'review' | 'policy.manage' | 'access.manage' | 'automation.manage'
export type Grant = {
  principalId: string; walletId: string; scope: 'direct' | 'subtree'
  effect: 'allow' | 'deny'; permissions: readonly Permission[]
}
export type FinancialEvent = Project & {
  version: 1; id: string; occurredAt: string; factId: string
  correlationId: string; causationId?: string; automationChain: readonly string[]
} & (
  | { type: 'collection.completed' | 'collection.reversed'; transactionId: string
      connectionId: string; journalId: string; lines: readonly Line[]; reference: string }
  | { type: 'wallet.balance.changed'; walletId: string; connectionId: string }
  | { type: 'payout.completed' | 'payout.failed'; transactionId: string; reference: string; connectionId: string }
)
export type Schedule = { type: 'cron'; expression: string; timezone: string; missed: 'skip' | 'latest' }
export type Automation = {
  key: string; principalId: string; concurrency: 'forbid'
} & (
  | { trigger: Schedule; action:
      | { kind: 'allocate-available'; from: string; allocation: Allocation; connectionId: string }
      | { kind: 'sweep'; from: string; to: string; retain: Money; connectionId: string }
      | Settlement }
  | { trigger: { type: 'collection.completed'; walletId: string }
      action: { kind: 'transfer-share'; basisPoints: number; to: string } }
  | { trigger: { type: 'wallet.balance.changed'; walletId: string }
      action: { kind: 'top-up'; from: string; below: Money; target: Money; maximum: Money } }
  | { trigger: { type: 'once'; at: string }; action: { kind: 'release'; reservationId: string } }
)
export type Run = { id: string; automationId: string; version: number; operationIds: readonly string[]
  state: 'pending' | 'running' | 'waiting' | 'completed' | 'skipped' | 'review' | 'cancelled' }
export type Receipt = { id: string; version: number }
export interface MerchantClient {
  wallets: {
    create(input: WalletSpec & Write): Promise<Wallet>
    balance(walletId: string): Promise<Balance>
    budget(walletId: string): Promise<readonly (Budget & { spent: Money; reserved: Money; remaining: Money })[]>
    statement(walletId: string, scope: Scope, cursor?: string): Promise<{ lines: readonly (Line & {
      journalId: string; connectionId: string; direction: 'debit' | 'credit'
    })[]; next?: string }>
  }
  configure(input: Write & { walletId: string; expectedVersion: number; policy: Policy; budgets: readonly Budget[] }): Promise<Receipt>
  grant(input: Grant & Write): Promise<Receipt>
  preview(command: Command): Promise<Preview>
  execute(input: Command & Write): Promise<Transaction>
  get(id: string): Promise<Transaction>
  reserve(input: Write & { payout: Omit<Payout, 'reservationId'>; expiresAt: string }): Promise<Hold>
  release(input: Write & { reservationId: string }): Promise<Hold>
  decide(input: Write & { transactionId: string; planVersion: string; decision: 'approve' | 'reject' }): Promise<Transaction>
  automations: {
    create(input: Automation & Write): Promise<Receipt>
    pause(input: Write & { automationId: string }): Promise<Receipt>
    getRun(id: string): Promise<Run>
    retry(input: Write & { runId: string }): Promise<Run>
  }
}
export interface Momo {
  merchant(merchantId: string): MerchantClient
  createMerchant(input: Write & { externalId: string; name: string; connectionIds: readonly string[] }): Promise<Receipt>
}
export declare function createMomo(options: { baseURL: string; apiKey: string }): Momo
