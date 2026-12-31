---
"@momo/core": minor
"@momo/engine": minor
---

Run the ledger and coordinator on self-hosted workerd with PostgreSQL storage, Drizzle migrations, alarms and repair. The ledger accepts a LedgerStore. The coordinator accepts asynchronous storage, numbers every save, and derives provider IDs from the operation. A paused mode stops sending after a backup is restored. Allocations are limited to 1000 lines.
