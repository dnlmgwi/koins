import type { Command, Project, Write } from '@momo/contracts'
import { MomoError } from '@momo/contracts/primitives'
import { commandIdentity } from '@momo/core/identity'
import type { Storage } from '@momo/engine/storage'
import { z } from 'zod'

/** A day, with room for a signer whose clock is a little ahead. */
const MAX_AHEAD_MS = 86_400_000 + 5 * 60_000
const payloadSchema = z.strictObject({
  approver: z.string(), merchantId: z.string(), idempotencyKey: z.string(), command: z.looseObject({}), phone: z.string(), network: z.string(), expiresAt: z.iso.datetime(),
})
const decode = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))

/**
 * Decide whether a payout that Momo has not seen before may be accepted. Returns the approver, if one was needed or given.
 * The signature covers the whole command and its idempotency key, so one approval can only ever make one payment.
 */
export async function approve(storage: Storage, now: number, project: Project, key: string, command: Command, token?: string): Promise<string | undefined> {
  const refuse = (condition: unknown) => { if (!condition) throw new MomoError('APPROVAL_INVALID') }
  if (token === undefined) {
    const above = command.kind === 'payout' ? await storage.approvalAbove(project) : undefined
    if (above !== undefined && BigInt(command.amount.minor) > BigInt(above)) throw new MomoError('APPROVAL_REQUIRED')
    return undefined
  }
  refuse(command.kind === 'payout')
  const [, body = '', signature = ''] = /^([\w-]+)\.([\w-]{86})$/.exec(token) ?? []
  const payload = (() => {
    try { return payloadSchema.parse(JSON.parse(new TextDecoder().decode(decode(body)))) } catch { throw new MomoError('APPROVAL_INVALID') }
  })()
  const publicKey = await storage.approver(project.applicationId, payload.approver)
  refuse(publicKey)
  const imported = await crypto.subtle.importKey('spki', decode(publicKey ?? ''), 'Ed25519', false, ['verify'])
  refuse(await crypto.subtle.verify('Ed25519', imported, decode(signature), new TextEncoder().encode(`momo-approval-v1.${body}`)))

  const left = Date.parse(payload.expiresAt) - now
  refuse(left > 0 && left <= MAX_AHEAD_MS && payload.merchantId === project.merchantId && payload.idempotencyKey === key)
  const [signed, sent] = await Promise.all([payload.command, command].map(async value => {
    try { return (await commandIdentity(project, { ...value, idempotencyKey: key } as Command & Write)).fingerprint } catch { return undefined }
  }))
  refuse(signed !== undefined && signed === sent)
  // An ID keeps its number and network for good, so checking it once is enough. It stops an approved ID being registered first by someone else.
  const recipient = command.kind === 'payout' ? await storage.beneficiary(project, command.beneficiaryId) : undefined
  refuse(recipient && recipient.phone === payload.phone.replace(/^\+/, '') && recipient.network === payload.network)
  return payload.approver
}
