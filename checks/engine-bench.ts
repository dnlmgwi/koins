import { database, startEngine, startRail } from './workerd/harness'

// Manual benchmark: the ledger object alone, then whole payouts against the simulated provider. Run: pnpm bench:engine
const project = { applicationId: 'bench', merchantId: 'm' }
const mwk = (minor: number) => ({ currency: 'MWK', minor: `${minor}` })
const phone = '265999000000'
const network = 'AIRTEL_MWI'
await database(true)
const rail = await startRail()
const engine = await startEngine(rail, { speed: 1 })
const wallet = await engine.call('createWallet', project, { key: 'w', currency: 'MWK', type: 'hybrid' })
let next = 0

async function collect() {
  const id = `c${next++}`
  const command = { kind: 'collection', amount: mwk(1_000_000), phone, reference: id, feeBearer: 'customer', onMismatch: 'review', allocation: { kind: 'fixed', lines: [{ walletId: wallet.id, amount: mwk(1_000_000) }] } }
  const request = { kind: 'collection', providerId: id, connectionId: 'main', amount: command.amount, reference: id, phone, network }
  await engine.call('post', { ...project, operationId: id, planVersion: '1', connectionId: 'main', command, estimatedFee: mwk(0), evidence: { request, observation: { outcome: 'paid', providerId: id, connectionId: 'main', amount: command.amount, providerReference: 'x' } } })
}
async function reserve() {
  const id = `p${next++}`
  const operation = { ...project, operationId: id, planVersion: '1', connectionId: 'main' }
  const command = { kind: 'payout', walletId: wallet.id, amount: mwk(1000), maxFee: mwk(50), beneficiaryId: 'b', reference: id, funding: { scope: 'direct' } }
  const request = { kind: 'payout', providerId: id, connectionId: 'main', amount: command.amount, reference: id, beneficiaryId: 'b', phone, network }
  const hold = await engine.call('reserve', { ...operation, command, legs: [{ walletId: wallet.id, amount: mwk(1050) }], expiresAt: new Date(Date.now() + 600_000).toISOString() })
  await engine.call('transition', { ...operation, holdId: hold.id, to: 'in-flight', request })
  return () => engine.call('post', { ...operation, command, holdId: hold.id, estimatedFee: mwk(28), evidence: { request, observation: { outcome: 'paid', providerId: id, connectionId: 'main', amount: command.amount, providerReference: 'x' } } })
}
async function rate(label: string, count: number, run: () => Promise<unknown>) {
  const times: number[] = []
  const start = performance.now()
  let left = count
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (left-- > 0) { const at = performance.now(); await run(); times.push(performance.now() - at) }
  }))
  times.sort((a, b) => a - b)
  console.log(`${label}: ${Math.round(count / (performance.now() - start) * 1000)}/s, p50 ${times[count >> 1]?.toFixed(0)} ms, p99 ${times[Math.floor(count * 0.99)]?.toFixed(0)} ms`)
}

await rate('collections posted', 1000, collect)
const actor = { ...project, principalId: 'bench', kind: 'service' }
const whole = performance.now()
const ids: string[] = []
await rate('whole payouts accepted', 300, async () => {
  const command = { kind: 'payout', walletId: wallet.id, amount: mwk(1000), maxFee: mwk(50), beneficiaryId: 'b', reference: 'r', funding: { scope: 'direct' } }
  ids.push((await engine.call('accept', actor, `k${next++}`, command)).operationId)
})
while (rail.payments.size < ids.length) await new Promise(done => setTimeout(done, 20))
console.log(`whole payouts sent to the provider: ${Math.round(ids.length / (performance.now() - whole) * 1000)}/s`)
await rate('payouts (reserve, dispatch, post)', 400, async () => (await reserve())())
for (const open of [100, 1000]) {
  const count = open - (open === 1000 ? 100 : 0)
  await rate(`reaching ${open} payouts in flight`, count, reserve)
  await rate(`payouts with ${open} already in flight`, 150, async () => (await reserve())())
}
const at = performance.now()
await engine.call('statement', project, wallet.id, 'direct')
console.log(`statement page over ${(await engine.dump()).journals.length} journals: ${(performance.now() - at).toFixed(0)} ms`)
await engine.destroy()
await (await database()).destroy()
rail.close()
