import type { Collection, Command, Decision, Distribution, FinancialEvent, Money, Payout, Project, Source, Hold, Line, Allocation, Transfer } from '@momo/contracts'

export type ProviderRequest = {
  providerId: string; connectionId: string; amount: Money; reference: string
} & (
  | { kind: 'collection'; phone: string; network: string }
  // The number is frozen when the payout is planned. Later beneficiary edits must not change it.
  | { kind: 'payout'; beneficiaryId: string; phone: string; network: string }
  | { kind: 'refund'; originalProviderId: string }
)
export type Observation =
  // not-found means the provider answered and has no such payment yet. It is not proof of failure.
  | { outcome: 'unknown'; reason?: 'not-found' }
  | { outcome: 'pending' }
  | { outcome: 'refused' | 'failed'; code: string }
  | { outcome: 'paid' | 'reversed'; providerId: string; connectionId: string
      amount: Money; fee?: Money; providerReference: string }
export interface Provider {
  capabilities(source: Source): Promise<readonly ProviderRequest['kind'][]>
  /**
   * A refusal is final only for the first send of a providerId. After any unknown result,
   * a refused retry says nothing about the earlier send. Settle it with status.
   * Throws only before any I/O. Once a request may have left, the result must be an Observation.
   */
  submit(request: ProviderRequest): Promise<Observation>
  status(request: ProviderRequest): Promise<Observation>
  verifyNotification(request: Request): Promise<Pick<ProviderRequest,'kind' | 'providerId' | 'connectionId'>>
}
export type Actor = Project & { principalId: string; kind: 'user' | 'service' | 'automation' }
export interface PolicyEvaluator {
  evaluate(actor: Actor, command: Command, version: string): Promise<Decision>
}
export interface Allocator {
  resolve(total: Money, allocation: Allocation): readonly Line[]
}
export type Operation = Project & { operationId: string; planVersion: string; connectionId: string }
export type Evidence = { request: ProviderRequest; observation: Extract<Observation, { outcome: 'paid' | 'reversed' }> }
export type Refusal = { request: ProviderRequest; observation: Extract<Observation, { outcome: 'refused' | 'failed' }> }
/** A deficit is money the provider took that the merchant's wallets could not cover. It needs review. */
export type Posting = { journalId: string; deficit?: Money }
export interface Ledger {
  /** Legs cover the amount plus maxFee exactly. All legs are held or none. */
  reserve(input: Operation & { command: Payout; legs: readonly Line[]; expiresAt: string
    /** The caller verified a signed approval for exactly this payout. */
    approved?: boolean }): Promise<Hold>
  /** Dispatch binds one provider attempt to the hold. Releasing it afterwards needs that attempt's definitive failure. */
  transition(input: Operation & { holdId: string } & (
    | { to: 'in-flight'; request: ProviderRequest }
    // notSent is only for a first submit that threw before any provider I/O.
    // abandoned is a person accepting that the payment may still arrive. It is not proof of failure.
    | { to: 'released'; refusal?: Refusal; notSent?: true; abandoned?: true }
  )): Promise<Hold>
  /**
   * External money needs evidence from Provider.status. M11 adds refunds and settlements.
   * A payout against an earlier reservation posts under the reservation's operationId and planVersion.
   * A reversal seen before the payment was posted records both effects and needs chargedFee,
   * the fee originally taken, because the reversal only states the fee returned.
   * Every posting needs a fee: the observed one, or estimatedFee when the provider reports none.
   * State zero explicitly. For a reversal it is the fee returned. Merchant-borne collection fees
   * are charged to feeWalletId, so allocations keep the full amount.
   */
  post(input: Operation & (
    | { command: Transfer | Distribution }
    | { command: Collection; evidence: Evidence; estimatedFee?: Money; chargedFee?: Money; feeWalletId?: string }
    | { command: Payout; evidence: Evidence; estimatedFee?: Money; chargedFee?: Money; holdId: string }
  )): Promise<Posting>
}
export interface Scheduler { wakeAt(instant: string): Promise<void> }
export interface EventSink { publish(event: FinancialEvent): Promise<void> }
export interface Coordinator {
  accept(actor: Actor, key: string, command: Command, approval?: string): Promise<{ operationId: string }>
  resume(operationId: string): Promise<void>
}
