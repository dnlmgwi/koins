import { previewAllocation } from '@momo/core/allocation'
import { commandIdentity } from '@momo/core/identity'
import { money, type Collection } from '@momo/sdk'

// Local calculation only. These opaque IDs stand in for an approved Tili charge.
export async function preview(phone: string, chargeId: string) {
  const request = {
    kind: 'collection', reference: chargeId, phone,
    amount: money('15000', 'MWK'), onMismatch: 'review', feeBearer: 'customer',
    allowedConnectionIds: ['shared-pawapay'],
    allocation: {
      kind: 'fixed',
      lines: [
        { walletId: 'savings', amount: money('10000', 'MWK') },
        { walletId: 'social', amount: money('3000', 'MWK') },
      ],
      remainderWalletId: 'repayments',
    },
  } satisfies Collection
  const identity = await commandIdentity(
    { applicationId: 'tili', merchantId: 'chikondi' },
    { ...request, idempotencyKey: chargeId },
  )
  return { identity, lines: previewAllocation(request.amount, request.allocation) }
}
