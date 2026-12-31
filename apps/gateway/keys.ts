import { createHash, createPublicKey, randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { apiKeys, approvers } from '@momo/engine/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'

const permissions = ['read', 'collection', 'payout', 'transfer', 'allocate', 'wallet.manage', 'beneficiary.manage', 'policy.manage', 'review'] as const
const usage = `Usage:
  keys create --app tili --name server --allow read,collection,payout [--merchant chikondi] [--days 90]
  keys list
  keys revoke <id>
  approvers add --app tili --name quorum --public-key <base64>
  approvers list
  approvers revoke <id>
Permissions: ${permissions.join(', ')}
Without --merchant, a key covers every merchant of the application.`

/** Needs the login that owns the tables. The engine's own login cannot create or revoke keys. */
export async function keys(url: string, args: string[]): Promise<string> {
  const { positionals: [command, target, ...rest], values } = parseArgs({
    args, allowPositionals: true, options: {
      app: { type: 'string' }, name: { type: 'string' }, allow: { type: 'string' },
      merchant: { type: 'string', multiple: true }, days: { type: 'string' },
    },
  })
  if (rest.length > 0 || (target !== undefined && command !== 'revoke')) throw Error(usage)
  const pool = new pg.Pool({ connectionString: url, max: 1 })
  const db = drizzle(pool, { casing: 'snake_case' })
  try {
    if (command === 'create') {
      const allowed = values.allow?.split(',') ?? []
      const days = values.days === undefined ? undefined : Number(values.days)
      if (!values.app?.trim() || !values.name?.trim() || allowed.length === 0 || !allowed.every(item => (permissions as readonly string[]).includes(item)) ||
        (days !== undefined && !(Number.isInteger(days) && days > 0))) throw Error(usage)
      const id = randomBytes(8).toString('hex')
      const secret = randomBytes(32).toString('base64url')
      await db.insert(apiKeys).values({
        id, application: values.app, name: values.name, merchants: values.merchant ?? null, permissions: allowed,
        hash: createHash('sha256').update(secret).digest('hex'), expiresAt: days === undefined ? null : new Date(Date.now() + days * 86_400_000),
      })
      return `momo_${id}_${secret}`
    }
    if (command === 'list') {
      const rows = await db.select().from(apiKeys).orderBy(apiKeys.createdAt)
      return rows.map(key => [key.id, key.application, key.name, key.merchants?.join(',') ?? 'all merchants', key.permissions.join(','),
        key.revokedAt ? 'revoked' : key.expiresAt && key.expiresAt < new Date() ? 'expired' : 'active'].join('  ')).join('\n')
    }
    if (command === 'revoke' && target) {
      const done = await db.update(apiKeys).set({ revokedAt: new Date() }).where(and(eq(apiKeys.id, target), isNull(apiKeys.revokedAt))).returning({ id: apiKeys.id })
      if (done.length === 0) throw Error('No active key has that ID.')
      return `Revoked ${target}`
    }
    throw Error(usage)
  } finally {
    await pool.end()
  }
}

/** Who may sign approvals. Momo only ever sees the public key. */
export async function approverKeys(url: string, args: string[]): Promise<string> {
  const { positionals: [command, target, ...rest], values } = parseArgs({
    args, allowPositionals: true, options: { app: { type: 'string' }, name: { type: 'string' }, 'public-key': { type: 'string' } },
  })
  if (rest.length > 0 || (target !== undefined && command !== 'revoke')) throw Error(usage)
  const pool = new pg.Pool({ connectionString: url, max: 1 })
  const db = drizzle(pool, { casing: 'snake_case' })
  try {
    if (command === 'add') {
      if (!values.app?.trim() || !values.name?.trim()) throw Error(usage)
      const key = (() => {
        try { return createPublicKey({ key: Buffer.from(values['public-key'] ?? '', 'base64'), format: 'der', type: 'spki' }) } catch { return undefined }
      })()
      if (key?.asymmetricKeyType !== 'ed25519') throw Error('--public-key must be an Ed25519 public key, as base64 of its DER form.')
      const id = randomBytes(8).toString('hex')
      await db.insert(approvers).values({ id, application: values.app, name: values.name, publicKey: key.export({ format: 'der', type: 'spki' }).toString('base64') })
      return id
    }
    if (command === 'list') {
      const rows = await db.select().from(approvers).orderBy(approvers.createdAt)
      return rows.map(row => [row.id, row.application, row.name, row.revokedAt ? 'revoked' : 'active'].join('  ')).join('\n')
    }
    if (command === 'revoke' && target) {
      const done = await db.update(approvers).set({ revokedAt: new Date() }).where(and(eq(approvers.id, target), isNull(approvers.revokedAt))).returning({ id: approvers.id })
      if (done.length === 0) throw Error('No active approver has that ID.')
      return `Revoked ${target}`
    }
    throw Error(usage)
  } finally {
    await pool.end()
  }
}
