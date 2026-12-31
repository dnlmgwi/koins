import type { Payout } from '@momo/contracts'

const encode = (bytes: Uint8Array) => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

/**
 * Sign one approved payout. Pass the result to execute with the same command and idempotency key.
 * Run it only where the decision is made, away from the API key, and take phone and network from your own verified record.
 */
export async function signApproval(approver: { id: string; privateKeyPem: string }, approved: {
  merchantId: string; idempotencyKey: string; command: Payout & { authorizationId?: string }; phone: string; network: string
  /** At most a day ahead. An hour by default. */
  expiresAt?: Date
}): Promise<string> {
  const der = Uint8Array.from(atob(approver.privateKeyPem.replace(/-----(BEGIN|END) PRIVATE KEY-----|\s/g, '')), char => char.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', der, 'Ed25519', false, ['sign'])
  const { expiresAt = new Date(Date.now() + 3_600_000), merchantId, idempotencyKey, command, phone, network } = approved
  const payload = { approver: approver.id, merchantId, idempotencyKey, command, phone, network, expiresAt: expiresAt.toISOString() }
  const body = encode(new TextEncoder().encode(JSON.stringify(payload)))
  return `${body}.${encode(new Uint8Array(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(`momo-approval-v1.${body}`))))}`
}
