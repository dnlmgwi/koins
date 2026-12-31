import type { Money } from '@momo/contracts'
import type { ProviderRequest } from '@momo/contracts/ports'
import { fromMinor, identifierSchema, MomoError, moneySchema, positiveMoneySchema } from '@momo/contracts/primitives'
import { z } from 'zod'

/** Merchant-paid provider fees. partsPerMillion 33300 means 3.33%. */
export type RateCard = {
  version: string
  rates: readonly { network: string; kind: ProviderRequest['kind']; partsPerMillion: number; fixed?: Money }[]
}
const cardSchema = z.object({
  version: identifierSchema,
  rates: z.array(z.object({
    network: identifierSchema, kind: z.enum(['collection', 'payout', 'refund']),
    partsPerMillion: z.int().min(0).max(1_000_000), fixed: moneySchema.optional(),
  })),
})

/**
 * Estimate the fee for one payment, rounded up so books never overstate cash.
 * A missing or duplicated rate throws. State a zero rate explicitly when there is no fee.
 */
export function quoteFee(card: RateCard, payment: { network: string; kind: ProviderRequest['kind']; amount: Money }): Money {
  const parsed = cardSchema.safeParse(card)
  const amount = positiveMoneySchema.safeParse(payment.amount)
  if (!parsed.success || !amount.success) throw new MomoError('INVALID_MONEY')
  const [rate, ...others] = parsed.data.rates.filter(r => r.network === payment.network && r.kind === payment.kind)
  if (!rate || others.length > 0) throw new MomoError('NOT_FOUND')
  const { currency, minor } = amount.data
  if (rate.fixed && rate.fixed.currency !== currency) throw new MomoError('CURRENCY_MISMATCH')
  const variable = (BigInt(minor) * BigInt(rate.partsPerMillion) + 999_999n) / 1_000_000n
  return fromMinor(variable + BigInt(rate.fixed?.minor ?? '0'), currency)
}
