import type { MerchantClient, Money } from '@momo/sdk'

export async function setup(business: MerchantClient) {
  const currency = 'MWK'
  const monthly: Money = { currency, minor: '35000000' }
  const root = await business.wallets.create({
    key: 'operations', type: 'hybrid', currency, idempotencyKey: 'create-operations',
  })
  const child = await business.wallets.create({
    key: 'salaries', type: 'account', parentId: root.id, currency, idempotencyKey: 'create-salaries',
  })
  await business.configure({
    walletId: child.id, expectedVersion: 0, idempotencyKey: 'salary-controls-v1',
    budgets: [{ period: 'monthly', timezone: 'Africa/Blantyre', scope: 'direct', limit: monthly }],
    policy: {
      allowAncestorSpending: false, allowSiblingTransfers: false,
      approvals: [{ above: { currency, minor: '10000000' },
        require: [{ mode: 'native', count: 2, excludeRequester: true }] }],
    },
  })
  // Assumes the parent is funded and the named source is authorized.
  await business.execute({
    kind: 'transfer', from: root.id, to: child.id, connectionId: 'main',
    amount: monthly, idempotencyKey: 'salary-funding-2027-01',
  })
  return business.wallets.balance(root.id)
}

// Pre-provisioned, narrowly scoped automation principals and wallet IDs.
export async function rules(business: MerchantClient) {
  await business.automations.create({
    key: 'budget', principalId: 'budget-bot', concurrency: 'forbid',
    idempotencyKey: 'budget-v1',
    trigger: { type: 'cron', expression: '0 8 1 * *', timezone: 'Africa/Blantyre', missed: 'skip' },
    action: { kind: 'allocate-available', from: 'revenue', connectionId: 'main',
      allocation: { kind: 'percentage', lines: [{ walletId: 'operations', basisPoints: 6000 }],
        remainderWalletId: 'reserves' } },
  })
  return business.automations.create({
    key: 'tax', principalId: 'tax-bot', concurrency: 'forbid', idempotencyKey: 'tax-v1',
    trigger: { type: 'collection.completed', walletId: 'store' },
    action: { kind: 'transfer-share', basisPoints: 1500, to: 'tax' },
  })
}
