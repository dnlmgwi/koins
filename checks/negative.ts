import type { Money, ApprovalRule, MerchantClient, Transfer, Automation } from '@momo/sdk'
declare const client: MerchantClient
declare const transfer: Transfer
// @ts-expect-error writes must carry stable identities
client.execute(transfer)
// @ts-expect-error no floating-point amounts
export const bad: Money = { currency: 'MWK', minor: 1.25 }
// @ts-expect-error requester cannot approve their own request
export const approval: ApprovalRule = { mode: 'native', count: 1, excludeRequester: false }
// @ts-expect-error scheduled actions cannot read an event amount
export const invalid: Automation = { key: 'a', principalId: 'p', concurrency: 'forbid', trigger: { type: 'cron', expression: '* * * * *', timezone: 'UTC', missed: 'skip' }, action: { kind: 'transfer-share', basisPoints: 1, to: 'tax' } }
