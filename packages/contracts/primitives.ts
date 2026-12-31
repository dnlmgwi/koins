import type { Allocation, Minor, Money } from '@momo/contracts'
import { z } from 'zod'

export const currencyExponents = Object.freeze({ MWK: 2, ZMW: 2, TZS: 2, UGX: 0 })
const maxMinor = 9223372036854775807n

const messages = {
  INVALID_MONEY: 'Invalid monetary amount or unsupported currency.',
  CURRENCY_MISMATCH: 'Currencies must match.',
  OVERFLOW: 'Amount exceeds the storage limit.',
  INVALID_ALLOCATION: 'Invalid allocation.',
  INVALID_COMMAND: 'Invalid command.',
  NOT_FOUND: 'Wallet, connection, hold or operation not found.',
  CONFLICT: 'The identity was already used for a different request.',
  INVALID_WALLET: 'The wallet cannot be used this way.',
  INSUFFICIENT_FUNDS: 'Insufficient available funds.',
  HOLD_STATE: 'The hold cannot make this transition.',
  EVIDENCE_MISMATCH: 'Provider evidence does not match the operation.',
  FEE_TOO_HIGH: 'The estimated provider fee exceeds the permitted maximum.',
  LIMIT_EXCEEDED: 'The payout is over a spending limit.',
  APPROVAL_REQUIRED: 'This payout needs a signed approval.',
  APPROVAL_INVALID: 'The approval is not valid for this payout.',
  PAUSED: 'New payments are paused.',
  UNSUPPORTED: 'This operation is not supported yet.',
  TEMPLATE_UNRESOLVED: 'Resolve the allocation template before preview.',
} as const
export type MomoErrorCode = keyof typeof messages

/** Domain failures never echo request values. The HTTP layer adds request IDs. */
export class MomoError extends Error {
  readonly code: MomoErrorCode
  readonly retryable = false

  constructor(code: MomoErrorCode) {
    super(messages[code])
    this.name = 'MomoError'
    this.code = code
  }
}

const currencySchema = z.enum(Object.keys(currencyExponents) as (keyof typeof currencyExponents)[])

// Bound and validate the string before any bigint conversion.
const minorSchema = z.string()
  .regex(/^(?:0|[1-9][0-9]{0,18})$/)
  .pipe(z.string().refine(value => BigInt(value) <= maxMinor))
  .transform(value => value as Minor)

export const moneySchema = z.strictObject({ currency: currencySchema, minor: minorSchema })
export const positiveMoneySchema = moneySchema.refine(value => value.minor !== '0')

function checked(value: Money) {
  const result = moneySchema.safeParse(value)
  if (!result.success) throw new MomoError('INVALID_MONEY')
  return result.data
}

/** Convert checked internal bigint arithmetic back to wire money. */
export function fromMinor(minor: bigint, currency: string): Money {
  if (minor < 0n) throw new MomoError('INVALID_MONEY')
  if (minor > maxMinor) throw new MomoError('OVERFLOW')
  return { currency, minor: `${minor}` }
}

/** Parse major units without rounding. Provider precision may be stricter. */
export function money(decimal: string, currency: string): Money {
  const code = currencySchema.safeParse(currency)
  if (!code.success || typeof decimal !== 'string' || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(decimal)) {
    throw new MomoError('INVALID_MONEY')
  }
  const exponent = currencyExponents[code.data]
  if (decimal.length > 20) throw new MomoError('OVERFLOW')
  const [whole = '', fraction = ''] = decimal.split('.')
  if (fraction.length > exponent) throw new MomoError('INVALID_MONEY')
  return fromMinor(BigInt(whole + fraction.padEnd(exponent, '0')), currency)
}

export function formatMoney(value: Money): string {
  const { currency, minor } = checked(value)
  const exponent = currencyExponents[currency]
  if (exponent === 0) return minor
  const digits = minor.padStart(exponent + 1, '0')
  return `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`
}

function operands(a: Money, b: Money): [bigint, bigint] {
  const left = checked(a)
  const right = checked(b)
  if (left.currency !== right.currency) throw new MomoError('CURRENCY_MISMATCH')
  return [BigInt(left.minor), BigInt(right.minor)]
}

export function add(a: Money, b: Money): Money {
  const [left, right] = operands(a, b)
  return fromMinor(left + right, a.currency)
}

export function subtract(a: Money, b: Money): Money {
  const [left, right] = operands(a, b)
  return fromMinor(left - right, a.currency)
}

export const identifierSchema = z.string().min(1).max(256).refine(value => value === value.trim() && !value.includes('\0'))
const id = identifierSchema
const line = z.strictObject({ walletId: id, amount: positiveMoneySchema })

/** Bounds the size of one journal, and the work of checking one request. */
export const MAX_LINES = 1000
const planSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('fixed'), lines: z.array(line).min(1).max(MAX_LINES), remainderWalletId: id.exactOptional(),
  }),
  z.strictObject({
    kind: z.literal('percentage'),
    lines: z.array(z.strictObject({ walletId: id, basisPoints: z.int().min(1).max(10000) })).min(1).max(MAX_LINES),
    remainderWalletId: id.exactOptional(),
  }),
  z.strictObject({
    kind: z.literal('weighted'),
    lines: z.array(z.strictObject({ walletId: id, weight: z.int().positive() })).min(1).max(MAX_LINES),
  }),
  z.strictObject({
    kind: z.literal('waterfall'), caps: z.array(line).min(1).max(MAX_LINES), remainderWalletId: id,
  }),
  z.strictObject({ kind: z.literal('template'), templateId: id, version: z.int().positive() }),
]).refine(plan => {
  if (plan.kind === 'template') return true
  const lines = plan.kind === 'waterfall' ? plan.caps : plan.lines
  const ids = lines.map(entry => entry.walletId)
  if (plan.kind !== 'weighted' && plan.remainderWalletId) ids.push(plan.remainderWalletId)
  if (new Set(ids).size !== ids.length) return false
  if (plan.kind !== 'percentage') return true
  const total = plan.lines.reduce((sum, entry) => sum + entry.basisPoints, 0)
  return total === 10000 || (total < 10000 && plan.remainderWalletId !== undefined)
}, 'Destinations must be unique and percentages must cover the total exactly.')

// Accept the same optional-field representation as a JSON round trip.
export const allocationSchema: z.ZodType<Allocation> = z.preprocess(value => {
  if (value && typeof value === 'object' && 'remainderWalletId' in value &&
      value.remainderWalletId === undefined && 'kind' in value &&
      (value.kind === 'fixed' || value.kind === 'percentage')) {
    const { remainderWalletId: _, ...rest } = value
    return rest
  }
  return value
}, planSchema)
