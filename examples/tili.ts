import type { Momo, FinancialEvent, Collection, Payout } from '@momo/sdk'
import { money } from '@momo/sdk'

// Fixture amounts come from Tili's approved charge snapshot. No member wallets.
// pawaPay's charge comes out of the group's own 'fees' wallet, so members are credited in full.
export async function collect(momo: Momo, chargeId: string, phone: string) {
  const group = momo.merchant('chikondi')
  const command = {
    kind: 'collection', amount: money('15000', 'MWK'), phone, reference: chargeId,
    allowedConnectionIds: ['shared-pawapay'], feeBearer: 'merchant', onMismatch: 'review',
    allocation: { kind: 'fixed', lines: [
      { walletId: 'savings', amount: money('10000', 'MWK') },
      { walletId: 'social', amount: money('3000', 'MWK') },
      { walletId: 'repayments', amount: money('2000', 'MWK') },
    ] },
  } satisfies Collection
  return group.execute({ ...command, idempotencyKey: chargeId })
}

// Only Tili's trusted server submits the verified decision reference.
export async function disburse(momo: Momo, decisionId: string, attemptId: string) {
  const group = momo.merchant('chikondi')
  const command = {
    kind: 'payout', walletId: 'savings', amount: money('50000', 'MWK'),
    maxFee: money('500', 'MWK'), beneficiaryId: 'verified-member-destination',
    funding: { scope: 'direct', allowedConnectionIds: ['shared-pawapay'] },
    reference: attemptId,
  } satisfies Payout
  const quote = await group.preview(command)
  if (quote.decision.result === 'deny') return quote
  return group.execute({ ...command, authorizationId: decisionId, idempotencyKey: attemptId })
}

// Input is already authenticated and tenant scoped. Tili's settlement handler
// checks the saved charge, actual source and amounts and deduplicates the fact.
export async function receive(event: FinancialEvent, settle: (e: FinancialEvent) => Promise<void>) {
  if (event.applicationId !== 'tili' || event.merchantId !== 'chikondi') throw Error('Wrong tenant')
  if (event.type === 'collection.completed' || event.type === 'collection.reversed') await settle(event)
}
