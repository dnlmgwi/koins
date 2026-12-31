import type { OperationRecord } from '@momo/core/coordinator'
import type { Journal, StoredEffect, StoredHold, StoredLimits, StoredWallet } from '@momo/core/ledger'
import { sql } from 'drizzle-orm'
import { bigint, boolean, check, customType, index, integer, pgTable, primaryKey, text, timestamp, unique } from 'drizzle-orm/pg-core'

// Text, not jsonb: the ledger compares records as text, and jsonb would reorder their keys. JSON has no bigint.
const encode = (value: unknown) => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? { $minor: `${item}` } : item)
const doc = <T>() => customType<{ data: T; driverData: string }>({
  dataType: () => 'text',
  toDriver: encode,
  fromDriver: value => JSON.parse(value, (_, item) => typeof item?.$minor === 'string' ? BigInt(item.$minor) : item),
})().notNull()
const seq = () => bigint({ mode: 'number' }).generatedAlwaysAsIdentity()

/** `tenant` is the ledger's key for one merchant of one application. */
export const wallets = pgTable('wallets', {
  seq: seq(), tenant: text().notNull(), id: text().notNull(), key: text().notNull(), doc: doc<StoredWallet>(),
}, t => [primaryKey({ columns: [t.tenant, t.id] }), unique().on(t.tenant, t.key)])

export const holds = pgTable('holds', {
  seq: seq(), id: text().primaryKey(), tenant: text().notNull(), operation: text().notNull(), plan: text().notNull(),
  connection: text().notNull(), open: boolean().notNull(), created: bigint({ mode: 'number' }).notNull().default(0),
  /** What a closed hold counts towards spending limits. Null while open, and when nothing was sent. */
  spent: bigint({ mode: 'bigint' }), doc: doc<StoredHold>(),
}, t => [unique().on(t.tenant, t.operation, t.plan, t.connection), index().on(t.connection).where(sql`${t.open}`), index().on(t.tenant).where(sql`${t.open}`), index().on(t.tenant, t.created, t.spent).where(sql`${t.spent} IS NOT NULL`)])

/** Rebuildable from journals. The tenant is empty for provider cash, which merchants share. */
export const balances = pgTable('balances', {
  account: text().primaryKey(), tenant: text().notNull(), minor: bigint({ mode: 'bigint' }).notNull(),
}, t => [index().on(t.tenant), check('wallets_not_negative', sql`${t.minor} >= 0 OR ${t.account} NOT LIKE '["wallet"%'`)])

export const effects = pgTable('effects', { key: text().primaryKey(), doc: doc<StoredEffect>() })
export const attempts = pgTable('attempts', { key: text().primaryKey() })
export const journals = pgTable('journals', {
  seq: bigint({ mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(), id: text().notNull().unique(), tenant: text().notNull(), doc: doc<Journal>(),
}, t => [index().on(t.tenant, t.seq)])

export const operations = pgTable('operations', {
  id: text().primaryKey(), tenant: text().notNull(), status: text().notNull(), revision: integer().notNull(),
  /** When it needs work next, in milliseconds. Null when nothing is left to do. */
  nextAt: bigint({ mode: 'number' }),
  /** Every connection and provider ID it may be sent under, so a callback can find it. */
  attempts: text().array().notNull(), doc: doc<OperationRecord>(),
}, t => [index().on(t.nextAt), index().using('gin', t.attempts)])

/** Spending limits. Each change adds a version, so the history stays. */
export const limits = pgTable('limits', {
  tenant: text().notNull(), version: integer().notNull(), doc: doc<StoredLimits>(),
}, t => [primaryKey({ columns: [t.tenant, t.version] })])

/** Who a payout may be sent to. Never edited, so a changed number needs a new ID. */
export const beneficiaries = pgTable('beneficiaries', {
  tenant: text().notNull(), id: text().notNull(), phone: text().notNull(), network: text().notNull(),
  createdBy: text().notNull(), createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.tenant, t.id] })])

/** The engine login can only read these. Keys are created and revoked by the owner's command. */
export const apiKeys = pgTable('api_keys', {
  id: text().primaryKey(), application: text().notNull(), name: text().notNull(),
  /** Null means every merchant of the application, including future ones. */
  merchants: text().array(), permissions: text().array().notNull(),
  /** SHA-256 of a random 256-bit secret. The secret itself is shown once and never stored. */
  hash: text().notNull(), createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp({ withTimezone: true }), revokedAt: timestamp({ withTimezone: true }),
})

/** Public keys of whoever may approve payouts for an application. The engine login can only read them. */
export const approvers = pgTable('approvers', {
  id: text().primaryKey(), application: text().notNull(), name: text().notNull(), publicKey: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(), revokedAt: timestamp({ withTimezone: true }),
})

/** One row, written at setup. Sandbox balances must never be paid out as real money. */
export const installation = pgTable('installation', {
  one: boolean().primaryKey().default(true), environment: text().notNull(),
}, t => [check('installation_one_row', sql`${t.one}`)])
