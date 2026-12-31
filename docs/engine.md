# Engine

`@momo/engine` in `apps/engine` runs the [coordinator](coordinator.md) and [ledger](ledger.md) as Durable Objects on self-hosted workerd. PostgreSQL holds every financial record, through Drizzle. workerd's own disk holds only wake-ups, which can be rebuilt. It has no authentication. Do not expose it before the M07 gateway exists.

```ts
export const { LedgerObject, TransactionObject } = defineEngine(env => ({ database, connections, resolveBeneficiary, resolveNetwork, feeWallet, onAlert }))
// In the gateway, after authentication:
const engine = createEngine(env)
const { operationId } = await engine.accept(actor, idempotencyKey, command)
```

Bind the classes as `LEDGER` and `TRANSACTIONS` with `enableSql = true` and `localDisk` storage, on compatibility date 2026-12-01 or later. At 2025-06-01, errors lost their codes between objects. The outbound network must allow both PostgreSQL and the provider. The [test harness](../checks/workerd/harness.ts) has a working example, except that it only allows private addresses.

## Database setup

1. `DATABASE_URL=... pnpm db:migrate` as the role that owns the tables. The engine refuses to start on a database migrated by another build, so stop it, migrate, then start the new build.
2. Create a `momo_engine` login and run [grants.sql](../apps/engine/grants.sql). Give the engine that login, which cannot change or delete history.
3. Keep `fsync` and `full_page_writes` on. For live money, add a standby and list it in `synchronous_standby_names`, so a confirmed payment is on two disks. The engine asks for `synchronous_commit = on` itself.

After changing `schema.ts`, run `pnpm db:generate` and commit the new migration. Never edit a released one.

Connect directly or through a session-mode pooler. The database address may only set `ssl` options, so it cannot override the engine's safety settings. Encrypted connections to PostgreSQL have not been tested here.

## Objects

| Object | One per | Holds |
| --- | --- | --- |
| `LedgerObject` | workerd process | The connection pool to PostgreSQL, and the repair alarm |
| `TransactionObject` | Operation | The operation's ID and its alarm |

- **Atomic ledger.** Each change takes one lock, loads the records it can need, applies the unchanged ledger rules in memory and saves everything in one transaction. Asking for a record that was not loaded is an error, never an empty answer.
- **Several engines.** The lock covers every engine on the database. An operation can only be saved on top of the revision that was read, so an engine working from an old copy stops before it sends.
- **Order before a send.** The hold and `submitting` state are committed in PostgreSQL before the provider is called. The operation row carries its provider IDs, so a callback can always find it.
- **Repair.** Every five minutes the ledger object wakes operations that missed their time. This also rebuilds wake-ups after workerd's disk is lost.
- **Lost connections.** PostgreSQL ends a statement or an idle transaction after 10 seconds, so a dead engine cannot keep the lock. The engine gives up on a silent database after 20 seconds and reconnects. The outcome of that call is unknown, and repeating it is safe.
- **Errors** carry only PostgreSQL's code. Drizzle's own messages repeat query values, including phone numbers.
- **Unknown operation IDs** are rejected first, because addressing an object creates a file.

All ledger changes run one at a time, for every merchant and connection. The architecture planned one ledger per connection and currency. Use one lock per connection when the rates below are not enough.

## Runtime findings

Measured on workerd 1.20261217.1, macOS arm64. The version is pinned exactly.

- Alarms fire after a restart without anything calling the object. A failed alarm retries after about two seconds.
- A stub stays broken after its object resets, so the engine takes a new stub for every call.
- Alarms are sometimes lost: they stay set in the past and did not fire while watched, up to 11 seconds. In a bare worker setting many alarms milliseconds apart, 84 and 81 of 120 objects lost theirs in two runs, and none did in most others. The cause is unknown. The ledger object repairs these, and its own alarm can be lost too, so call `engine.repair()` from a timer outside workerd every few minutes.
- A single node does not need `--experimental`, but workerd's own schema marks `localDisk` storage as experimental and subject to incompatible change. Only wake-ups are stored there now.
- An object can share PostgreSQL connections between its requests and alarms, and reconnects after the database restarts.

`pnpm bench:engine` on the same busy machine, with PostgreSQL 18 forcing each change to disk, 32 clients over HTTP and a simulated provider:

| Work | Rate | p99 |
| --- | ---: | ---: |
| Whole payouts, accepted and sent | 64/s | 244 ms to accept |
| Ledger only: collections posted | 509/s | 106 ms |
| Ledger only: payouts with 100 already in flight | 110/s | 323 ms |
| Ledger only: payouts with 1,000 already in flight | 23/s | 1,717 ms |

SQLite on local disk sent about 292 payouts a second. The cost buys the option of a standby holding every confirmed payment. Expect lower rates with PostgreSQL on another machine, and lower again with a synchronous standby. Each change loads every open hold on its connection, so cost grows with payouts in flight. A statement reads all of a merchant's journals. No expected payment volume has been recorded to compare with.

## Operating limits

- Never remove a connection while it has unfinished operations. They retry until it returns, and only sent ones reach review.
- Full phone numbers are stored in holds and in immutable effects, so they cannot be erased. Retention needs a decision before live use (M14).

## Backup and restore

See [how to back up and practise a restore](backup.md). Back up PostgreSQL with point-in-time recovery. workerd's disk needs no backup. Losing it only delays wake-ups until the next repair.

A synchronous standby that takes over has every confirmed payment, so it needs no restore. The rest of this section applies when you go back to an older copy.

**A restored backup can pay twice if it starts sending at once.** It lacks payments made after it was taken. A repeated request sends the same provider ID only if the same source and plan version are chosen again, and restored balances can change both. Operations caught just before sending can also send again on their own alarm.

1. Start with `paused: true`. New collections, payouts and `resolve` decisions are refused with `PAUSED`, and nothing unsent leaves. Payments already sent are still checked and posted.
2. Compare the ledger with the provider's statements since the backup. Record what is missing.
3. Stay paused for at least an hour, so every unsent operation in the backup expires instead of sending. Some of them may have been paid, so include them in the comparison.
4. Remove `paused` only if nothing is missing. If any payment is missing, stay paused. There is no way to add it back until M11, and unpausing would let a repeated request pay it again. Correcting the balance alone would not prevent that.
