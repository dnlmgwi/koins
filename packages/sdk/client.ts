import type { Command, Limits, LimitsUse, LimitsVersion, MerchantClient, Transaction, Write } from '@momo/contracts'

/** Never read this as a payment's outcome. Repeat the request with the same idempotency key, or look the payment up. */
export class MomoApiError extends Error {
  constructor(readonly code: string, message: string, readonly status: number | undefined, readonly retryable: boolean, readonly requestId: string | undefined) {
    super(message)
    this.name = 'MomoApiError'
  }
}

/** The parts of MerchantClient the gateway serves today. The rest arrive with M08 and later. */
export type GatewayMerchant = Pick<MerchantClient, 'get'> & {
  /** approval comes from signApproval, for a payout above the merchant's approvalAbove. */
  execute(input: Command & Write, approval?: string): Promise<Transaction>
  wallets: Pick<MerchantClient['wallets'], 'create' | 'balance' | 'statement'>
  /** set replaces all limits. expectedVersion is 0 the first time. */
  limits: { get(): Promise<LimitsUse>; set(limits: Limits, expectedVersion: number): Promise<LimitsVersion> }
  /** Register who a payout may go to. An ID keeps its number for good. */
  registerBeneficiary(id: string, to: { phone: string; network: string }): Promise<{ id: string }>
}
export type GatewayClient = { merchant(merchantId: string): GatewayMerchant }

export function createMomo(options: { baseURL: string; apiKey: string; fetch?: typeof fetch; timeoutMs?: number }): GatewayClient {
  const { baseURL, apiKey, fetch: send = globalThis.fetch, timeoutMs = 30_000 } = options
  const base = new URL(baseURL)
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) throw Error('Use an https address, because the API key travels with every request.')

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let status: number | undefined
    // biome-ignore lint/suspicious/noExplicitAny: the reply is checked below
    let reply: any
    try {
      const response = await send(new URL(path, base), {
        method, redirect: 'manual', // workerd rejects 'error'. A 3xx fails the ok check.
        signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      status = response.status
      reply = await response.json()
      if (response.ok) return reply
    } catch {
      // The underlying error may hold the request. Momo may still have received it.
    }
    const error = reply?.error
    if (typeof error?.code === 'string') throw new MomoApiError(error.code, String(error.message), status, error.retryable === true, error.requestId)
    throw new MomoApiError('UNAVAILABLE', 'No usable answer from Momo. The request may still have been received.', status, true, undefined)
  }

  return {
    merchant(merchantId) {
      const root = `/v1/merchants/${encodeURIComponent(merchantId)}`
      const at = (kind: string, id: string) => `${root}/${kind}/${encodeURIComponent(id)}`
      return {
        execute: (input, approval) => call('POST', `${root}/execute`, { ...input, approval }),
        get: id => call('GET', at('transactions', id)),
        registerBeneficiary: (id, to) => call('PUT', at('beneficiaries', id), to),
        limits: { get: () => call('GET', `${root}/limits`), set: (limits, expectedVersion) => call('PUT', `${root}/limits`, { ...limits, expectedVersion }) },
        wallets: {
          // A wallet's own key already makes this safe to repeat.
          create: ({ idempotencyKey: _, authorizationId: __, ...spec }) => call('POST', `${root}/wallets`, spec),
          balance: id => call('GET', `${at('wallets', id)}/balance`),
          statement: (id, scope, cursor) => call('GET', `${at('wallets', id)}/statement?${new URLSearchParams({ scope, ...(cursor === undefined ? {} : { cursor }) })}`),
        },
      }
    },
  }
}
