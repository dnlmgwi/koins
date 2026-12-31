import type { Provider } from '@momo/core'
import { PawaPayError } from '@momo/pawapay/transport'
import { z } from 'zod'

export type VerifierOptions = {
  /** The exact URL configured in the pawaPay dashboard. Inbound Host headers are not trusted. */
  callbackUrl: string
  /** Return a P-256 ECDSA verification key, or undefined for an unknown ID. */
  resolveKey: (id: string) => Promise<CryptoKey | undefined>
  now?: () => number
}

const LABEL = 'sig-pp'
const CLOCK_SKEW_SECONDS = 60
// Leaves room for the second, post-quantum signature pawaPay has announced (about 6,300 characters).
const MAX_HEADER_LENGTH = 16_384
const uuid = z.uuid().regex(/^[^A-Z]+$/)
const bodySchema = z.object({
  depositId: uuid.optional(), payoutId: uuid.optional(), refundId: uuid.optional(),
})

function assert(condition: unknown): asserts condition {
  if (!condition) throw new PawaPayError('INVALID_NOTIFICATION')
}

/** Read one member of an RFC 8941 dictionary. The value pattern must consume trailing whitespace. Other signatures may be present, repeated labels may not. */
function member(header: string | null, value: string) {
  assert(header && header.length <= MAX_HEADER_LENGTH)
  const pattern = new RegExp(`[ \\t]*([a-z*][a-z0-9_.*-]*)=(${value})(,|$)`, 'y')
  const members = new Map<string, string>()
  while (pattern.lastIndex < header.length) {
    const match = pattern.exec(header)
    assert(match?.[1] && match[2] && !members.has(match[1]))
    members.set(match[1], match[2].trim())
  }
  const result = members.get(LABEL)
  assert(result)
  return result
}

function decode(value: string) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0))
}

/** pawaPay signs callbacks with DER ECDSA. WebCrypto expects raw r||s. */
function rawSignature(der: Uint8Array) {
  const raw = new Uint8Array(64)
  assert(der[0] === 0x30 && der[1] === der.length - 2)
  let offset = 2
  for (const end of [32, 64]) {
    const size = der[offset + 1]
    assert(der[offset] === 0x02 && size !== undefined && size > 0 && offset + 2 + size <= der.length)
    let integer = der.subarray(offset + 2, offset + 2 + size)
    if (integer[0] === 0) integer = integer.subarray(1)
    assert(integer.length <= 32)
    raw.set(integer, end - integer.length)
    offset += 2 + size
  }
  assert(offset === der.length)
  return raw
}

function parseInput(input: string) {
  const match = /^\(("[^"\\]+"(?: "[^"\\]+")*)\)((?:;[a-z]+=(?:"[^"\\]*"|\d{1,12}))+)$/.exec(input)
  assert(match?.[1] && match[2])
  const names = match[1].slice(1, -1).split('" "')
  const pairs = [...match[2].matchAll(/;([a-z]+)=("[^"\\]*"|\d+)/g)].map(m => [m[1] ?? '', m[2] ?? ''] as const)
  const params = new Map(pairs)
  assert(new Set(names).size === names.length && params.size === pairs.length)
  return { names, params }
}

/** A verified callback is only a lookup hint. Confirm the outcome with Provider.status. */
export function createVerifier(connectionId: string, options?: VerifierOptions): Provider['verifyNotification'] {
  let url: URL | undefined
  try {
    url = options && new URL(options.callbackUrl)
  } catch {
    throw new PawaPayError('INVALID_CONFIG')
  }
  return async request => {
    try {
      assert(options && url && request.method === 'POST')
      const { headers } = request
      const input = member(headers.get('signature-input'), '\\((?:"[^"]*"|[^"()])*\\)(?:"[^"]*"|[^",])*')
      const signature = member(headers.get('signature'), ':[A-Za-z0-9+/=]+:[ \\t]*')
      const { names, params } = parseInput(input)
      const required = ['@method', '@authority', '@path', 'content-digest', ...(url.search ? ['@query'] : [])]
      assert(required.every(name => names.includes(name)))

      const now = (options.now ?? Date.now)() / 1000
      const created = Number(params.get('created') ?? Number.NaN)
      const expires = Number(params.get('expires') ?? Number.NaN)
      assert(created <= now + CLOCK_SKEW_SECONDS && expires > now && created < expires)
      assert(params.get('alg') === '"ecdsa-p256-sha256"')
      const keyId = params.get('keyid')?.slice(1, -1)
      assert(keyId)

      const derived = new Map([
        ['@method', 'POST'], ['@authority', url.host], ['@path', url.pathname], ['@query', url.search || '?'],
      ])
      const lines = names.map(name => {
        const value = name.startsWith('@') ? derived.get(name) : headers.get(name)?.trim()
        assert(value !== undefined)
        return `"${name}": ${value}`
      })
      const signed = new TextEncoder().encode([...lines, `"@signature-params": ${input}`].join('\n'))
      const key = await options.resolveKey(keyId)
      assert(key)
      assert(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key,
        rawSignature(decode(signature.slice(1, -1))), signed))

      // Read the body only once the headers are authenticated.
      const body = await request.arrayBuffer()
      const digest = /^sha-512=:([A-Za-z0-9+/]+={0,2}):$/.exec(headers.get('content-digest')?.trim() ?? '')?.[1]
      const actual = new Uint8Array(await crypto.subtle.digest('SHA-512', body))
      assert(digest && btoa(String.fromCharCode(...actual)) === digest)

      const { depositId, payoutId, refundId } = bodySchema.parse(JSON.parse(new TextDecoder().decode(body)))
      // Refund callbacks may name the original deposit.
      if (refundId && !payoutId) return { kind: 'refund', providerId: refundId, connectionId }
      if (payoutId && !refundId && !depositId) return { kind: 'payout', providerId: payoutId, connectionId }
      assert(depositId && !payoutId)
      return { kind: 'collection', providerId: depositId, connectionId }
    } catch (error) {
      // Key retrieval outages stay distinguishable from forged callbacks.
      if (error instanceof PawaPayError) throw error
      throw new PawaPayError('INVALID_NOTIFICATION')
    }
  }
}
