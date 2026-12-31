export type PawaPayErrorCode = 'INVALID_CONFIG' | 'INVALID_REQUEST' | 'INVALID_NOTIFICATION' |
  'INVALID_RESPONSE' | 'TRANSPORT_ERROR' | 'HTTP_ERROR'

/** Never attach error bodies, credentials or the underlying fetch exception. */
export class PawaPayError extends Error {
  readonly code: PawaPayErrorCode
  constructor(code: PawaPayErrorCode) {
    super(code)
    this.name = 'PawaPayError'
    this.code = code
  }
}

export type TransportOptions = {
  token: string
  environment?: 'sandbox' | 'production'
  fetch?: typeof fetch
  timeoutMs?: number
}

export function createTransport(options: TransportOptions) {
  const { token, environment = 'sandbox', timeoutMs = 20_000, fetch: send = globalThis.fetch } = options
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token) ||
    !['sandbox', 'production'].includes(environment) || typeof send !== 'function' ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new PawaPayError('INVALID_CONFIG')
  }
  const host = environment === 'production' ? 'https://api.pawapay.io' : 'https://api.sandbox.pawapay.io'
  return async (path: string, body?: unknown): Promise<unknown> => {
    if (!path.startsWith('/v2/')) throw new PawaPayError('INVALID_REQUEST')
    const response = await (async () => {
      try {
        return await send(host + path, {
          method: body === undefined ? 'GET' : 'POST',
          // workerd rejects 'error' by default. Unfollowed 3xx replies fail the ok check below.
          redirect: 'manual',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      } catch {
        throw new PawaPayError('TRANSPORT_ERROR')
      }
    })()
    if (!response.ok || response.redirected) throw new PawaPayError('HTTP_ERROR')
    try {
      return await response.json()
    } catch {
      throw new PawaPayError('INVALID_RESPONSE')
    }
  }
}
