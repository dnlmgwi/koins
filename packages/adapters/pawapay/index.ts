import type { Observation, Provider, ProviderRequest } from '@momo/core'
import { formatMoney, identifierSchema, money, positiveMoneySchema } from '@momo/contracts/primitives'
import { createDiscovery, networkSchema, phoneSchema, trimDecimal } from '@momo/pawapay/discovery'
import { createVerifier, type VerifierOptions } from '@momo/pawapay/notifications'
import { createTransport, PawaPayError, type TransportOptions } from '@momo/pawapay/transport'
import { z } from 'zod'

export { PawaPayError, type PawaPayErrorCode } from '@momo/pawapay/transport'

export type PawaPayOptions = TransportOptions & {
  /** The one Momo connection this token belongs to. Requests for any other are refused locally. */
  connectionId: string
  /** Omit to reject every callback. Keys default to pawaPay's public key endpoint. */
  notifications?: Omit<VerifierOptions, 'resolveKey'> & Partial<Pick<VerifierOptions, 'resolveKey'>>
}

// Lowercase only, so the echoed ID can be compared exactly.
const uuid = z.uuid().regex(/^[^A-Z]+$/)
const base = { providerId: uuid, connectionId: identifierSchema, amount: positiveMoneySchema, reference: identifierSchema }
const requestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('collection'), phone: phoneSchema, network: networkSchema }),
  z.strictObject({ ...base, kind: z.literal('payout'), beneficiaryId: identifierSchema, phone: phoneSchema, network: networkSchema }),
  z.strictObject({ ...base, kind: z.literal('refund'), originalProviderId: uuid }),
])

const routes = {
  collection: { path: '/v2/deposits', id: 'depositId', party: 'payer' },
  payout: { path: '/v2/payouts', id: 'payoutId', party: 'recipient' },
  refund: { path: '/v2/refunds', id: 'refundId', party: undefined },
} as const

const code = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)
const submissionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.enum(['ACCEPTED', 'DUPLICATE_IGNORED']) }),
  z.object({ status: z.literal('REJECTED'), failureReason: z.object({ failureCode: code }) }),
])
const recordSchema = z.record(z.string(), z.unknown())
const lookupSchema = z.object({ status: z.literal('FOUND'), data: recordSchema })
const paymentSchema = z.object({ amount: z.string(), currency: z.string(), clientReferenceId: z.string() })
const stateSchema = z.discriminatedUnion('status', [
  z.object({ status: z.enum(['ACCEPTED', 'ENQUEUED', 'PROCESSING', 'IN_RECONCILIATION']) }),
  z.object({ status: z.literal('COMPLETED'), providerTransactionId: identifierSchema }),
  z.object({ status: z.literal('FAILED'), failureReason: z.object({ failureCode: code }).optional() }),
])
const partySchema = z.object({
  type: z.literal('MMO'), accountDetails: z.object({ phoneNumber: z.string(), provider: z.string() }),
})

const unknown: Observation = Object.freeze({ outcome: 'unknown' })

function sameAmount(expected: ProviderRequest['amount'], amount: string, currency: string) {
  try {
    return currency === expected.currency && money(trimDecimal(amount), currency).minor === expected.minor
  } catch {
    return false
  }
}

export function createPawaPay(options: PawaPayOptions) {
  const { connectionId, notifications } = options
  if (!identifierSchema.safeParse(connectionId).success) throw new PawaPayError('INVALID_CONFIG')
  const send = createTransport(options)
  const discovery = createDiscovery(send)

  // Everything here runs before I/O, so a throw means nothing was sent.
  function prepare(input: ProviderRequest) {
    const parsed = requestSchema.safeParse(input)
    if (!parsed.success || parsed.data.connectionId !== connectionId) throw new PawaPayError('INVALID_REQUEST')
    const request = parsed.data
    if (request.kind === 'refund') return { request, party: undefined }
    return { request, party: { type: 'MMO', accountDetails: { phoneNumber: request.phone, provider: request.network } } }
  }

  const provider: Provider = {
    async capabilities(source) {
      if (source.connectionId !== connectionId) throw new PawaPayError('INVALID_REQUEST')
      const open = new Set((await discovery.limits()).filter(l => l.status !== 'CLOSED').map(l => l.kind))
      return [...open]
    },

    async submit(input) {
      const { request, party } = prepare(input)
      const route = routes[request.kind]
      const body = {
        [route.id]: request.providerId,
        // pawaPay rejects trailing fractional zeros.
        amount: trimDecimal(formatMoney(request.amount)),
        currency: request.amount.currency,
        clientReferenceId: request.reference,
        ...(route.party ? { [route.party]: party } : {}),
        ...(request.kind === 'refund' ? { depositId: request.originalProviderId } : {}),
      }
      let reply: unknown
      try {
        reply = await send(route.path, body)
      } catch {
        return unknown // The payment may exist. Only a status lookup can settle it.
      }
      const record = recordSchema.safeParse(reply)
      const result = submissionSchema.safeParse(reply)
      if (!result.success || record.data?.[route.id] !== request.providerId) return unknown
      if (result.data.status !== 'REJECTED') return { outcome: 'pending' }
      const { failureCode } = result.data.failureReason
      // pawaPay asks for a status check before treating UNKNOWN_ERROR as failed.
      return failureCode === 'UNKNOWN_ERROR' ? unknown : { outcome: 'refused', code: failureCode }
    },

    async status(input) {
      const { request, party } = prepare(input)
      const route = routes[request.kind]
      let reply: unknown
      try {
        reply = await send(`${route.path}/${request.providerId}`)
      } catch {
        return unknown
      }
      const found = lookupSchema.safeParse(reply)
      if (!found.success) {
        // A payment can still arrive after NOT_FOUND, so this is never a failure.
        const missing = z.object({ status: z.literal('NOT_FOUND') }).safeParse(reply).success
        return missing ? { outcome: 'unknown', reason: 'not-found' } : unknown
      }
      const { data } = found.data
      const payment = paymentSchema.safeParse(data)
      const state = stateSchema.safeParse(data)
      if (!payment.success || !state.success || data[route.id] !== request.providerId ||
        payment.data.clientReferenceId !== request.reference ||
        !sameAmount(request.amount, payment.data.amount, payment.data.currency)) return unknown
      if (route.party) {
        const actual = partySchema.safeParse(data[route.party]).data?.accountDetails
        if (actual?.phoneNumber !== party?.accountDetails.phoneNumber ||
          actual?.provider !== party?.accountDetails.provider) return unknown
      }
      // Refund lookups omit depositId in the V2 schema, so check it only when present.
      if (request.kind === 'refund' && data.depositId !== undefined &&
        data.depositId !== request.originalProviderId) return unknown
      switch (state.data.status) {
        case 'COMPLETED':
          return {
            outcome: 'paid', providerId: request.providerId, connectionId, amount: request.amount,
            providerReference: state.data.providerTransactionId,
          }
        case 'FAILED':
          return { outcome: 'failed', code: state.data.failureReason?.failureCode ?? 'UNSPECIFIED_FAILURE' }
        default:
          return { outcome: 'pending' }
      }
    },

    verifyNotification: createVerifier(connectionId,
      notifications && { ...notifications, resolveKey: notifications.resolveKey ?? discovery.publicKey }),
  }
  return { ...provider, discovery }
}
export type PawaPayProvider = ReturnType<typeof createPawaPay>
