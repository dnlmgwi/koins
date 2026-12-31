// Manual sandbox check. Sends one deposit, one payout and one refund. Never part of `pnpm check`.
// Prints statuses and field names only, never the token, phone numbers or raw payloads.
import type { ProviderRequest } from '@momo/core'
import { money } from '@momo/contracts/primitives'
import { createPawaPay } from '@momo/pawapay'

// Published test number that always completes: https://docs.pawapay.io/v2/docs/test_numbers
const phone = '265993456789'
const network = 'AIRTEL_MWI'
const connectionId = 'sandbox'
let last: Record<string, unknown> = {}

const pawapay = createPawaPay({
  token: process.env.PAWAPAY_TOKEN ?? '',
  environment: 'sandbox',
  connectionId,
  fetch: async (url, init) => {
    const response = await fetch(url, init)
    const body = await response.clone().json().catch(() => ({}))
    const data = body?.data ?? {}
    last = {
      http: response.status, status: body?.status, state: data.status,
      failure: body?.failureReason?.failureCode ?? data.failureReason?.failureCode,
      fields: Object.keys(data).sort().join(','), reference: data.clientReferenceId,
      partyFields: Object.keys((data.payer ?? data.recipient)?.accountDetails ?? {}).join(','),
    }
    return response
  },
})

async function run(request: ProviderRequest) {
  console.log(`\n${request.kind} ${request.providerId}`)
  const submitted = await pawapay.submit(request)
  console.log('  submit:', JSON.stringify(submitted), 'http', last.http, last.status, last.failure ?? '')
  for (let i = 0; i < 20; i++) {
    await new Promise(done => setTimeout(done, 3000))
    const seen = await pawapay.status(request)
    const settled = last.state === 'COMPLETED' || last.state === 'FAILED'
    if (!settled && last.status !== 'NOT_FOUND' && i < 19) continue
    const { reference, ...shape } = last
    console.log('  lookup:', JSON.stringify(shape))
    console.log('  client reference:', reference === undefined ? 'ABSENT' : reference === request.reference ? 'matches' : 'DIFFERENT')
    console.log('  adapter outcome:', seen.outcome)
    return last.state === 'COMPLETED'
  }
  return false
}

const limits = (await pawapay.discovery.limits('MWI')).filter(l => l.network === network)
console.log('limits:', limits.map(l => `${l.kind} ${l.status} ${l.min.minor}-${l.max.minor}`).join(' | ') || 'none')
console.log('balances:', JSON.stringify(await pawapay.discovery.balances('MWI')))

const base = () => ({ providerId: crypto.randomUUID(), connectionId, reference: `momo-check-${Date.now()}` })
const deposit = { ...base(), kind: 'collection', phone, network, amount: money('500', 'MWK') } as const
const small = money('100', 'MWK')
const deposited = await run(deposit)
await run({ ...base(), kind: 'payout', beneficiaryId: 'test', phone, network, amount: small })
if (deposited) await run({ ...base(), kind: 'refund', originalProviderId: deposit.providerId, amount: small })
else console.log('\nrefund skipped: the deposit did not complete')
