import type { Command, Project, Write } from '@momo/contracts'
import { add, allocationSchema, identifierSchema as id, MAX_LINES, MomoError, moneySchema, positiveMoneySchema } from '@momo/contracts/primitives'
import { previewAllocation } from '@momo/core/allocation'
import { z } from 'zod'

const projectSchema = z.strictObject({ applicationId: id, merchantId: id })
const connections = z.array(id).min(1).refine(ids => new Set(ids).size === ids.length)
const route = {
  allowedConnectionIds: connections.optional(),
  strategy: z.enum(['priority', 'cheapest', 'highest-balance', 'fastest']).optional(),
}
const funding = z.discriminatedUnion('scope', [
  z.strictObject({ ...route, scope: z.literal('direct') }),
  z.strictObject({ ...route, scope: z.literal('selected'),
    legs: z.array(z.strictObject({ walletId: id, amount: positiveMoneySchema })).min(1).max(MAX_LINES) }),
  z.strictObject({ ...route, scope: z.literal('subtree'),
    order: z.enum(['parent-first', 'children-first', 'proportional']) }),
])
const base = { amount: positiveMoneySchema, idempotencyKey: id, authorizationId: id.optional() }
const outgoing = { ...base, beneficiaryId: id, walletId: id, maxFee: moneySchema }
const commandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('collection'), phone: z.string().regex(/^\+?[1-9]\d{7,14}$/),
    reference: id, allocation: allocationSchema, allowedConnectionIds: connections.optional(),
    feeBearer: z.enum(['customer', 'merchant']), onMismatch: z.literal('review') }),
  z.strictObject({ ...outgoing, kind: z.literal('payout'), funding, reference: id, reservationId: id.optional() }),
  z.strictObject({ ...outgoing, kind: z.literal('settlement') }),
  z.strictObject({ ...base, kind: z.literal('refund'), originalId: id, reference: id }),
  z.strictObject({ ...base, kind: z.literal('transfer'), from: id, to: id, connectionId: id }),
  z.strictObject({ ...base, kind: z.literal('allocate'), from: id, allocation: allocationSchema, connectionId: id }),
])

/** Only run on validated JSON. Preserve arrays because routing and waterfall order matter. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, ordered(item)]))
}

export function parseCommand(input: unknown): Command & Write {
  const result = commandSchema.safeParse(input)
  if (!result.success) throw new MomoError('INVALID_COMMAND')
  const command = result.data
  if ('maxFee' in command) add(command.amount, command.maxFee)
  if (command.kind === 'transfer' && command.from === command.to) throw new MomoError('INVALID_COMMAND')
  if (command.kind === 'payout' && command.funding.scope === 'selected') {
    // Legs describe principal. The fee ceiling is validated separately at reservation.
    previewAllocation(command.amount, { kind: 'fixed', lines: command.funding.legs })
  }
  if ('allocation' in command && command.allocation.kind !== 'template') {
    const lines = previewAllocation(command.amount, command.allocation)
    if (command.kind === 'allocate' && lines.some(line => line.walletId === command.from)) {
      throw new MomoError('INVALID_COMMAND')
    }
  }
  // Strip undefined optional properties for exactOptionalPropertyTypes.
  return ordered(command) as Command & Write
}

/** Shape a SHA-256 digest as a version 4 UUID, which providers require. */
export const uuidFrom = (hash: string) =>
  `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`

export async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** The coordinator must atomically compare the stored fingerprint under key. */
export async function commandIdentity(project: Project, input: Command & Write) {
  const scope = projectSchema.safeParse(project)
  if (!scope.success) throw new MomoError('INVALID_COMMAND')
  const { idempotencyKey, ...intent } = parseCommand(input)
  const tenant = [scope.data.applicationId, scope.data.merchantId]
  const [key, fingerprint] = await Promise.all([
    digest(['momo:key:v1', ...tenant, idempotencyKey]),
    digest(['momo:intent:v1', ...tenant, intent]),
  ])
  return { key, fingerprint }
}
