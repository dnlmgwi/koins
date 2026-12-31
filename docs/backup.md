# Backups

PostgreSQL holds every financial record. If a backup misses the last ten minutes, Momo forgets which payouts it sent in those ten minutes, and could pay them again. So copies must be continuous. A nightly copy alone is not enough for real money.

## What to keep

| What | Where |
| --- | --- |
| The PostgreSQL database | Continuous backup away from the server, as below |
| `.env` | A password manager. It holds the database passwords and the pawaPay token |
| Tili's approval key | With Tili, never on this server |
| The `wakeups` and `certificates` volumes | Nothing to keep. Both are rebuilt |

Backups contain full phone numbers. Encrypt them, keep them private, and limit who can read them.

## Choose one

**Managed PostgreSQL (recommended).** Choose PostgreSQL 18 with point-in-time recovery, a synchronous standby in another zone, at least 14 days of history and encrypted connections. With a synchronous standby, losing one machine loses no confirmed payment, and no restore is needed. `compose.yaml` runs its own database, so using a managed one means removing the `postgres` service and changing `OWNER_DATABASE_URL` and `DATABASE_URL`. Encrypted database connections have not been tested with Momo yet.

**Your own server.** Archive PostgreSQL's log continuously to storage elsewhere, with a full copy every night. pgBackRest and WAL-G both do this for S3 and Cloudflare R2. Compose does not include either yet, so this must be set up and tested before real money. Even then, the last seconds before a crash can be lost, so follow every step under Restoring below.

Either way:

- Send an alert when a backup fails or the newest one is over 15 minutes old.
- Use storage credentials that can add backups but not delete them, so a stolen server cannot destroy them.
- Practise a restore every month and after every change to the setup. A backup that has never been restored is only a hope.

## One-off copy

Use this before an update, and for practice. It is safe while payments run. It is **not** a replacement for continuous backup.

~~~sh
docker compose exec -T postgres pg_dump -U postgres -Fc momo > momo.dump
~~~

Copy the file off the server, then delete it from the server.

## Practice restore

Use another machine, with its own `.env`. Take `PAWAPAY_TOKEN` from the sandbox or make one up, and never point the real domain at it. `PAWAPAY_ENVIRONMENT` must match the backup, because Momo refuses a database from the other one.

~~~sh
docker compose up --build --wait postgres
docker compose exec -T postgres pg_restore -U postgres -d momo --no-owner --no-privileges --exit-on-error --single-transaction < momo.dump
PAUSED=true docker compose up --build --wait gateway
~~~

The restore must finish without errors, and a few balances must match the live system. The automated checks run these commands on every change. Then delete the practice copy, because it holds real customer data.

## Restoring

First make sure the old server is off and cannot come back. Two running copies can both pay.

1. Restore to the latest possible moment, into a new database. Keep the old disk if there is one.
2. Set `PAUSED=true` in `.env` before starting the gateway.
3. **Cancel old access again.** The backup brings back API keys and approvers that were revoked after it was taken. Run `keys list` and `approvers list`, and revoke what should not be there. Check each merchant's spending limits, because later changes are gone too.
4. Follow [Backup and restore](engine.md#backup-and-restore): compare with pawaPay's statements, stay paused for at least an hour, and unpause only if no payment is missing.

If a payment is missing, stay paused. Momo cannot add it back until M11.
