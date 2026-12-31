import type { Allocation, Line, Money } from '@momo/contracts'
import { allocationSchema, MomoError, positiveMoneySchema } from '@momo/contracts/primitives'

type Share = { walletId: string; weight: bigint }

// Resolve leftover units by descending fractional share, then ascending wallet
// ID (UTF-16 code units, independent of locale). Only the ranking copy is sorted.
function distribute(total: bigint, shares: Share[]) {
  const divisor = shares.reduce((sum, share) => sum + share.weight, 0n)
  let left = total
  const quotas = shares.map(({ walletId, weight }) => {
    const product = total * weight
    const minor = product / divisor
    left -= minor
    return { walletId, minor, residue: product % divisor }
  })
  const ranked = [...quotas].sort((a, b) => {
    if (a.residue !== b.residue) return a.residue > b.residue ? -1 : 1
    return a.walletId < b.walletId ? -1 : a.walletId > b.walletId ? 1 : 0
  })
  for (const quota of ranked) {
    if (left === 0n) break
    quota.minor += 1n
    left -= 1n
  }
  return quotas
}

/** Pure preview in plan order. Zero awards are omitted. No wallet authorization or posting occurs here. */
export function previewAllocation(total: Money, plan: Allocation): readonly Line[] {
  const amount = positiveMoneySchema.safeParse(total)
  if (!amount.success) throw new MomoError('INVALID_MONEY')
  const resolved = allocationSchema.safeParse(plan)
  if (!resolved.success) throw new MomoError('INVALID_ALLOCATION')
  const rule = resolved.data
  if (rule.kind === 'template') throw new MomoError('TEMPLATE_UNRESOLVED')

  const { currency } = amount.data
  const units = BigInt(amount.data.minor)
  const lines: Line[] = []
  function award(walletId: string, minor: bigint) {
    if (minor > 0n) lines.push({ walletId, amount: { currency, minor: `${minor}` } })
  }

  if (rule.kind === 'weighted' || rule.kind === 'percentage') {
    const shares = rule.lines.map(line => ({
      walletId: line.walletId,
      weight: BigInt('weight' in line ? line.weight : line.basisPoints),
    }))
    if (rule.kind === 'percentage' && rule.remainderWalletId) {
      const assigned = shares.reduce((sum, share) => sum + share.weight, 0n)
      shares.push({ walletId: rule.remainderWalletId, weight: 10000n - assigned })
    }
    for (const { walletId, minor } of distribute(units, shares)) award(walletId, minor)
    return lines
  }

  let remaining = units
  for (const entry of rule.kind === 'fixed' ? rule.lines : rule.caps) {
    if (entry.amount.currency !== currency) throw new MomoError('CURRENCY_MISMATCH')
    const requested = BigInt(entry.amount.minor)
    if (rule.kind === 'fixed' && requested > remaining) throw new MomoError('INVALID_ALLOCATION')
    const granted = requested < remaining ? requested : remaining
    award(entry.walletId, granted)
    remaining -= granted
  }
  if (remaining > 0n) {
    if (!rule.remainderWalletId) throw new MomoError('INVALID_ALLOCATION')
    award(rule.remainderWalletId, remaining)
  }
  return lines
}
