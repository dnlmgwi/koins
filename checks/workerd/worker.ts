import { MomoError } from '@momo/contracts/primitives'
import { createEngine, defineEngine, type EngineConfig, type EngineEnv } from '@momo/engine'
import { createPawaPay, PawaPayError } from '@momo/pawapay'
import { malawi } from '@momo/pawapay/rates'

// Test host only. It has no authentication and must never be deployed.
type Env = EngineEnv & { RAIL: string; DATABASE: string; BASE: string; SPEED: string; CRASH_AT: string; CONNECTIONS: string; PAUSED: string }

const alerts: string[] = []
let writes = 0
let reset: string | undefined
let recovered = false

function config(env: Env): EngineConfig {
  const base = Number(env.BASE)
  const speed = Number(env.SPEED)
  return {
    database: env.DATABASE,
    now: () => base + (Date.now() - base) * speed,
    paused: env.PAUSED === 'true',
    connections: env.CONNECTIONS.split(',').map(connectionId => ({
      source: { connectionId, provider: 'pawapay', mode: 'pooled' },
      rates: malawi,
      provider: createPawaPay({
        token: connectionId, connectionId, notifications: { callbackUrl: `https://momo.example/hooks/${connectionId}` },
        fetch: (url, init) => fetch(String(url).replace('https://api.sandbox.pawapay.io', env.RAIL), init),
      }),
    })),
    resolveBeneficiary: async () => ({ phone: '265999000001', network: 'AIRTEL_MWI' }),
    resolveNetwork: async () => 'AIRTEL_MWI',
    onAlert: alert => { alerts.push(`${alert.type} ${alert.operationId}`) },
  }
}

/** Run alarms at the test's speed, and reset the object that makes step number CRASH_AT. An object can only reset itself. */
let patched = false
const contexts = new WeakMap<object, DurableObjectState>()
function count(ctx: DurableObjectState | undefined, env: Env) {
  if (++writes !== Number(env.CRASH_AT)) return
  reset = ctx?.id.toString()
  ctx?.abort('injected crash')
}
function instrument(ctx: DurableObjectState, env: Env) {
  contexts.set(ctx.storage, ctx)
  if (reset === ctx.id.toString()) recovered = true
  if (patched) return
  patched = true
  const speed = Number(env.SPEED)
  const storage = Object.getPrototypeOf(ctx.storage)
  const { setAlarm, getAlarm } = storage
  storage.setAlarm = function (time: number) {
    count(contexts.get(this), env)
    return setAlarm.call(this, Math.ceil(Date.now() + (time - Date.now()) / speed))
  }
  storage.getAlarm = async function () {
    const time = await getAlarm.call(this)
    return time === null ? null : Date.now() + (time - Date.now()) * speed
  }
}
const changes = ['reserve', 'transition', 'post', 'createWallet', 'moveWallet']
/** Reset before a change, and after it is saved but before the object learns that. */
async function around<T>(ctx: DurableObjectState, env: Env, change: () => Promise<T>) {
  count(ctx, env)
  const result = await change()
  count(ctx, env)
  return result
}

const base = defineEngine(config)
type Ledger = InstanceType<typeof base.LedgerObject>
export class LedgerObject extends base.LedgerObject {
  readonly #env: Env
  constructor(ctx: DurableObjectState, env: Env) { instrument(ctx, env); super(ctx, env); this.#env = env }
  override async call(...args: Parameters<Ledger['call']>) {
    return changes.includes(args[0]) ? around(this.ctx, this.#env, () => super.call(...args)) : super.call(...args)
  }
  override async save(op: Parameters<Ledger['save']>[0]) { return around(this.ctx, this.#env, () => super.save(op)) }
  async loseAlarm() { await this.ctx.storage.deleteAlarm() }
}
export class TransactionObject extends base.TransactionObject {
  constructor(ctx: DurableObjectState, env: Env) {
    instrument(ctx, env)
    // The same steps, seen from the payment's side.
    const wrap = (stub: DurableObjectStub<Ledger>) => ({
      load: (id: string) => stub.load(id),
      approve: (...args: Parameters<Ledger['approve']>) => stub.approve(...args),
      save: (op: Parameters<Ledger['save']>[0]) => around(ctx, env, () => stub.save(op)),
      call: (...args: Parameters<Ledger['call']>) => changes.includes(args[0]) ? around(ctx, env, async () => stub.call(...args)) : stub.call(...args),
    })
    super(ctx, { ...env, LEDGER: { getByName: (name: string) => wrap(env.LEDGER.getByName(name) as DurableObjectStub<Ledger>) } } as unknown as Env)
  }
  async inspect() {
    const alarm = await this.ctx.storage.getAlarm()
    return { alarmInMs: alarm && alarm - Date.now() }
  }
  /** Lose the wake-up, as a runtime that gives up on retries would. */
  async loseAlarm() { await this.ctx.storage.deleteAlarm() }
}
type TestEnv = Omit<Env, 'LEDGER' | 'TRANSACTIONS'> & { LEDGER: DurableObjectNamespace<LedgerObject>; TRANSACTIONS: DurableObjectNamespace<TransactionObject> }

export default {
  async fetch(request: Request, env: TestEnv): Promise<Response> {
    const { fn, args } = await request.json<{ fn: string; args: unknown[] }>()
    const engine = createEngine(env as unknown as Env)
    const ledger = env.LEDGER.getByName('ledger')
    const transaction = env.TRANSACTIONS.getByName(String(args[0] ?? 'none'))
    const calls: Record<string, (...args: never[]) => unknown> = {
      ...engine.ledger, accept: engine.accept, get: engine.get, resolve: engine.resolve, recheck: engine.resume, repair: engine.repair,
      notify: (connectionId: string, headers: Record<string, string>, body: string) =>
        engine.notify(connectionId, new Request('https://internal.example/', { method: 'POST', headers, body })),
      resume: (id: string) => transaction.resume(id), loseAlarm: () => transaction.loseAlarm(), inspect: () => transaction.inspect(),
      loseLedgerAlarm: () => ledger.loseAlarm(),
      writes: () => writes, recovered: () => recovered, alerts: () => alerts,
    }
    try {
      const value = await calls[fn]?.(...args as never[])
      return new Response(JSON.stringify({ value }, (_, item) => typeof item === 'bigint' ? `${item}` : item))
    } catch (error) {
      // Only a properly rebuilt error may show its code.
      return Response.json({ error: error instanceof MomoError || error instanceof PawaPayError ? error.code : `raw ${error}` })
    }
  },
}
