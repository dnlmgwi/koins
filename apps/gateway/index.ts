import type { Command, Limits, Permission, Project, Scope, WalletSpec, Write } from '@momo/contracts'
import type { Actor } from '@momo/contracts/ports'
import { identifierSchema, MomoError } from '@momo/contracts/primitives'
import { createEngine, defineEngine, type EngineConfig, type EngineEnv } from '@momo/engine'
import { createPawaPay } from '@momo/pawapay'
import { networkSchema, phoneSchema } from '@momo/pawapay/discovery'
import { malawi } from '@momo/pawapay/rates'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'

export type GatewayEnv = EngineEnv & {
  DATABASE_URL: string
  PAWAPAY_TOKEN: string
  /** production moves real money. Anything else but sandbox is refused. */
  PAWAPAY_ENVIRONMENT: string
  /** The address pawaPay calls, such as https://momo.example. */
  PUBLIC_URL: string
  /** true after restoring a backup. See docs/engine.md. */
  PAUSED: string
}
/** ponytail: one pooled pawaPay account. Read a list from configuration when a second account exists. */
const CONNECTION = 'shared-pawapay'
const MAX_BODY = 256 * 1024

function configure(env: GatewayEnv, send?: typeof fetch): EngineConfig {
  const environment = z.enum(['sandbox', 'production']).parse(env.PAWAPAY_ENVIRONMENT)
  const provider = createPawaPay({
    token: env.PAWAPAY_TOKEN, environment, connectionId: CONNECTION,
    notifications: { callbackUrl: new URL(`/hooks/${CONNECTION}`, env.PUBLIC_URL).href }, ...(send ? { fetch: send } : {}),
  })
  return {
    database: env.DATABASE_URL, environment, paused: z.enum(['true', 'false']).parse(env.PAUSED) === 'true',
    connections: [{ source: { connectionId: CONNECTION, provider: 'pawapay', mode: 'pooled' }, provider, rates: malawi }],
    resolveNetwork: async phone => (await provider.discovery.predict(phone)).network,
    onAlert: alert => console.warn(JSON.stringify({ level: 'alert', ...alert })),
  }
}

const problems = {
  UNAUTHENTICATED: 'Send a valid API key.',
  FORBIDDEN: 'This API key may not do that.',
  TOO_LARGE: 'The request is too large.',
  UNAVAILABLE: 'Momo could not finish the request. Repeat it with the same idempotency key.',
} as const
class Problem extends Error {
  constructor(readonly code: keyof typeof problems) { super(problems[code]) }
}
const statuses: Record<string, 401 | 403 | 404 | 409 | 413 | 503> = {
  UNAUTHENTICATED: 401, INVALID_NOTIFICATION: 401, FORBIDDEN: 403, APPROVAL_REQUIRED: 403, APPROVAL_INVALID: 403, NOT_FOUND: 404, CONFLICT: 409, TOO_LARGE: 413, PAUSED: 503, UNAVAILABLE: 503,
}

/** Calls between objects lose the error class but keep its code. */
const isForged = (error: Error) => 'code' in error && error.code === 'INVALID_NOTIFICATION'

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
const sha256 = async (text: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))

const beneficiarySchema = z.strictObject({ phone: z.string().transform(phone => phone.replace(/^\+/, '')).pipe(phoneSchema), network: networkSchema })
const decisionSchema = z.strictObject({ action: z.enum(['retry', 'abandon']), reason: identifierSchema })
const scopeSchema = z.enum(['direct', 'descendants', 'subtree']).default('direct')
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new MomoError('INVALID_COMMAND')
  return result.data
}

type Vars = { Bindings: GatewayEnv; Variables: { requestId: string } }
/** A test may replace fetch to simulate pawaPay. */
export function createGateway(send?: typeof fetch) {
  const engineFor = (env: GatewayEnv) => createEngine(env)

  /** The application comes only from the key. The merchant comes from the path and must be one the key covers. */
  async function authenticate(c: Context<Vars>) {
    const [, id, secret] = /^Bearer momo_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/.exec(c.req.header('authorization') ?? '') ?? []
    if (!id || !secret) throw new Problem('UNAUTHENTICATED')
    const key = await engineFor(c.env).apiKey(id)
    // Comparing hashes of a random secret reveals nothing useful through timing.
    if (!key || key.hash !== await sha256(secret)) throw new Problem('UNAUTHENTICATED')
    const merchantId = c.req.param('merchant') ?? ''
    if (!identifierSchema.safeParse(merchantId).success) throw new MomoError('INVALID_COMMAND')
    if (key.merchants && !key.merchants.includes(merchantId)) throw new Problem('FORBIDDEN')
    const project: Project = { applicationId: key.application, merchantId }
    const actor: Actor = { ...project, principalId: `key:${key.id}`, kind: 'service' }
    return { project, actor, permissions: key.permissions }
  }
  async function body(c: Context<Vars>): Promise<unknown> {
    try {
      return await c.req.json()
    } catch (error) {
      if (error instanceof Problem) throw error
      throw new MomoError('INVALID_COMMAND')
    }
  }
  async function allow(c: Context<Vars>, permission: Permission) {
    const caller = await authenticate(c)
    if (!caller.permissions.includes(permission)) throw new Problem('FORBIDDEN')
    return caller
  }
  const idOf = (c: Context<Vars>) => parse(identifierSchema, c.req.param('id'))

  const app = new Hono<Vars>()
  app.use(async (c, next) => {
    c.set('requestId', crypto.randomUUID())
    await next()
    c.header('x-request-id', c.get('requestId'))
    c.header('cache-control', 'no-store')
  })
  app.use(bodyLimit({ maxSize: MAX_BODY, onError: () => { throw new Problem('TOO_LARGE') } }))
  app.onError((error, c) => {
    const requestId = c.get('requestId')
    const known = error instanceof MomoError || error instanceof Problem || isForged(error)
    // Unexpected errors may hold request data, so only their type is logged.
    if (!known) console.error(JSON.stringify({ level: 'error', requestId, error: error.name }))
    const shown = known ? error as Error & { code: string } : new Problem('UNAVAILABLE')
    const status = statuses[shown.code] ?? 422
    return c.json({ error: { code: shown.code, message: shown.message, requestId, retryable: status === 503 } }, status, { 'x-request-id': requestId })
  })
  app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: 'No such address.', requestId: c.get('requestId'), retryable: false } }, 404))

  app.get('/health', c => c.json({ ok: true }))

  /** The signature is checked first, and the callback only prompts a status lookup. */
  app.post('/hooks/:connection', async c => {
    await engineFor(c.env).notify(c.req.param('connection'), c.req.raw)
    return c.json({ ok: true }) // The same answer whether or not it matched a payment.
  })

  const base = '/v1/merchants/:merchant'
  app.post(`${base}/execute`, async c => {
    const { project, actor, permissions } = await authenticate(c)
    const input = await body(c) as Partial<Command & Write> | null
    if (!input?.kind || !permissions.includes(input.kind)) throw new Problem('FORBIDDEN')
    // pawaPay bills this account for collections. Accepting 'customer' would credit money that pawaPay keeps.
    if (input.kind === 'collection' && input.feeBearer !== 'merchant') throw new MomoError('UNSUPPORTED')
    const { idempotencyKey, approval, ...command } = input as Command & Write & { approval?: unknown }
    if (approval !== undefined && typeof approval !== 'string') throw new MomoError('INVALID_COMMAND')
    const engine = engineFor(c.env)
    const { operationId } = await engine.accept(actor, idempotencyKey, command as Command, approval)
    return c.json(await engine.get(project, operationId), 202)
  })
  app.get(`${base}/transactions/:id`, async c => {
    const { project } = await allow(c, 'read')
    return c.json(await engineFor(c.env).get(project, idOf(c)))
  })
  /** A person's decision on a payment the provider cannot find after a day. */
  app.post(`${base}/transactions/:id/resolve`, async c => {
    const { project, actor } = await allow(c, 'review')
    const decision = parse(decisionSchema, await body(c))
    return c.json(await engineFor(c.env).resolve(project, idOf(c), { ...decision, principalId: actor.principalId }))
  })
  app.post(`${base}/wallets`, async c => {
    const { project } = await allow(c, 'wallet.manage')
    return c.json(await engineFor(c.env).ledger.createWallet(project, await body(c) as WalletSpec), 201)
  })
  app.get(`${base}/wallets/:id/balance`, async c => {
    const { project } = await allow(c, 'read')
    return c.json(await engineFor(c.env).ledger.balance(project, idOf(c)))
  })
  app.get(`${base}/wallets/:id/statement`, async c => {
    const { project } = await allow(c, 'read')
    const scope: Scope = parse(scopeSchema, c.req.query('scope'))
    return c.json(await engineFor(c.env).ledger.statement(project, idOf(c), scope, c.req.query('cursor')))
  })
  app.get(`${base}/limits`, async c => {
    const { project } = await allow(c, 'read')
    return c.json(await engineFor(c.env).ledger.limits(project))
  })
  /** Replaces the merchant's limits. expectedVersion is 0 the first time. */
  app.put(`${base}/limits`, async c => {
    const { project, actor } = await allow(c, 'policy.manage')
    const { expectedVersion, ...limits } = parse(z.looseObject({ expectedVersion: z.int().min(0) }), await body(c))
    return c.json(await engineFor(c.env).ledger.setLimits(project, limits as unknown as Limits, expectedVersion, actor.principalId))
  })
  /** Register who a payout may go to. An ID keeps its number for good. */
  app.put(`${base}/beneficiaries/:id`, async c => {
    const { project, actor } = await allow(c, 'beneficiary.manage')
    const id = idOf(c)
    await engineFor(c.env).addBeneficiary(project, id, parse(beneficiarySchema, await body(c)), actor.principalId)
    return c.json({ id })
  })

  return {
    app,
    /** For a private socket only. Wakes payments whose alarm was lost, and fails when the database is unreachable. */
    internal: { fetch: async (_: Request, env: GatewayEnv) => { await engineFor(env).repair(); return new Response('ok') } },
    objects: defineEngine<GatewayEnv>(env => configure(env, send)),
  }
}
