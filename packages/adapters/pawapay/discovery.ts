import type { ProviderRequest } from '@momo/core'
import { currencyExponents, money } from '@momo/contracts/primitives'
import { type createTransport, PawaPayError } from '@momo/pawapay/transport'
import { z } from 'zod'

/** MSISDN with country code, digits only. */
export const phoneSchema = z.string().regex(/^[1-9][0-9]{6,14}$/)
export const networkSchema = z.string().regex(/^[A-Z0-9_]{1,64}$/)
const countrySchema = z.string().regex(/^[A-Z]{3}$/)

type Money = ProviderRequest['amount']
/** Drop fractional zeros, which pawaPay forbids in requests but returns in replies. */
export const trimDecimal = (value: string) => value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')

export type Limit = {
  country: string; network: string; currency: string; kind: ProviderRequest['kind']
  /** DELAYED payouts are queued. CLOSED requests are rejected. */
  status: 'OPERATIONAL' | 'DELAYED' | 'CLOSED'
  decimals: 0 | 2; min: Money; max: Money
}

const kinds = { DEPOSIT: 'collection', PAYOUT: 'payout', REFUND: 'refund' } as const
const record = z.record(z.string(), z.unknown())

// The V2 schema documents a map keyed by operation. Published examples use arrays in two shapes.
const operationsSchema = z.union([z.array(record), record.transform(value => [value])])
  .transform(items => items.flatMap((item): [string, unknown][] => typeof item.operationType === 'string'
    ? [[item.operationType, item]] : Object.entries(item)))
const configSchema = z.object({
  countries: z.array(z.object({
    country: countrySchema,
    providers: z.array(z.object({
      provider: networkSchema,
      currencies: z.array(z.object({ currency: z.string(), operationTypes: operationsSchema })),
    })),
  })),
})
const operationSchema = z.object({
  status: z.enum(['OPERATIONAL', 'DELAYED', 'CLOSED']),
  decimalsInAmount: z.enum(['TWO_PLACES', 'NONE']),
  minAmount: z.string().optional(), maxAmount: z.string().optional(),
  minTransactionLimit: z.string().optional(), maxTransactionLimit: z.string().optional(),
})
const balancesSchema = z.object({ balances: z.array(z.object({
  country: countrySchema, currency: z.string(), balance: z.string().regex(/^[0-9]{1,30}(\.[0-9]{1,30})?$/), provider: z.string().optional(),
})) })
const predictionSchema = z.object({
  country: countrySchema, provider: networkSchema,
  phoneNumber: phoneSchema.optional(), msisdn: phoneSchema.optional(),
})
const keysSchema = z.array(z.object({ id: z.string(), key: z.string() })).min(1)

function checked<T>(parse: () => T): T {
  try {
    return parse()
  } catch {
    throw new PawaPayError('INVALID_RESPONSE')
  }
}

function query(country?: string) {
  if (country === undefined) return ''
  if (!countrySchema.safeParse(country).success) throw new PawaPayError('INVALID_REQUEST')
  return `?country=${country}`
}

function representable(value: string, currency: string) {
  try {
    return money(trimDecimal(value), currency)
  } catch {
    return null
  }
}

const supported = (currency: string) => Object.hasOwn(currencyExponents, currency)

/** Read-only V2 endpoints. Failures throw PawaPayError. */
export function createDiscovery(send: ReturnType<typeof createTransport>, now: () => number = Date.now) {
  let keys = new Map<string, string>()
  let refresh: Promise<void> | undefined
  let refreshedAt = Number.NEGATIVE_INFINITY
  let fetchedAt = Number.NEGATIVE_INFINITY

  async function fetchKeys() {
    const reply = await send('/v2/public-key/http')
    // Assign only on success, so a failed refresh keeps the keys already trusted.
    keys = checked(() => new Map(keysSchema.parse(reply).map(({ id, key }) => [id, key])))
    refreshedAt = now()
  }

  return {
    /** A suggestion. Have the customer confirm the network before charging. */
    async predict(phone: string) {
      if (typeof phone !== 'string' || !/^\+?[0-9][0-9 ()-]{6,30}$/.test(phone)) throw new PawaPayError('INVALID_REQUEST')
      const reply = await send('/v2/predict-provider', { phoneNumber: phone })
      return checked(() => {
        const result = predictionSchema.parse(reply)
        // The schema says phoneNumber, the Postman collection says msisdn.
        return { country: result.country, network: result.provider, phone: phoneSchema.parse(result.phoneNumber ?? result.msisdn) }
      })
    },

    /** Limits for currencies Momo supports. Other currencies are omitted. */
    async limits(country?: string): Promise<Limit[]> {
      const reply = await send(`/v2/active-conf${query(country)}`)
      return checked(() => configSchema.parse(reply).countries.flatMap(place =>
        place.providers.flatMap(network => network.currencies.filter(c => supported(c.currency)).flatMap(({ currency, operationTypes }) =>
          operationTypes.flatMap(([type, value]): Limit[] => {
            if (!Object.hasOwn(kinds, type)) return []
            const operation = operationSchema.parse(value)
            return [{
              country: place.country, network: network.provider, currency,
              kind: kinds[type as keyof typeof kinds], status: operation.status,
              decimals: operation.decimalsInAmount === 'NONE' ? 0 : 2,
              min: money(trimDecimal(operation.minAmount ?? operation.minTransactionLimit ?? ''), currency),
              max: money(trimDecimal(operation.maxAmount ?? operation.maxTransactionLimit ?? ''), currency),
            }]
          })))))
    },

    /**
     * Wallet balances for currencies Momo supports. Other currencies are omitted.
     * A null amount means pawaPay reported a value Momo cannot hold exactly, such as fractional UGX.
     */
    async balances(country?: string): Promise<{ country: string; network?: string; currency: string; amount: Money | null }[]> {
      const reply = await send(`/v2/wallet-balances${query(country)}`)
      return checked(() => balancesSchema.parse(reply).balances.filter(b => supported(b.currency)).map(b => ({
        country: b.country, ...(b.provider ? { network: b.provider } : {}), currency: b.currency, amount: representable(b.balance, b.currency),
      })))
    },

    /** Resolve a callback key, refetching daily or for an unseen ID, at most once a minute. */
    async publicKey(id: string): Promise<CryptoKey | undefined> {
      const known = keys.has(id)
      if (!known || now() - refreshedAt >= 86_400_000) {
        // The throttle stops unauthenticated callbacks from driving outbound requests.
        if (now() - fetchedAt >= 60_000) {
          fetchedAt = now()
          refresh = fetchKeys()
        }
        try {
          await refresh
        } catch (error) {
          if (!known) throw error
        }
      }
      const pem = keys.get(id)
      if (pem === undefined) return undefined
      const der = pem.replace(/-----(BEGIN|END) PUBLIC KEY-----|\s/g, '')
      try {
        return await crypto.subtle.importKey('spki', Uint8Array.from(atob(der), c => c.charCodeAt(0)),
          { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
      } catch {
        throw new PawaPayError('INVALID_RESPONSE')
      }
    },
  }
}
