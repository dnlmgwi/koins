# API and deployment

`apps/gateway` is the HTTP API in front of the [engine](engine.md). It runs in the same workerd process.

## Keys

Tili's server holds one API key. The application comes only from the key. The merchant comes from the address, and must be one the key covers. Every request reads the key from PostgreSQL, so a revoked key stops at once. The database stores only a hash of the secret.

~~~sh
docker compose run --rm admin keys create --app tili --name server --allow read,collection,payout,wallet.manage,beneficiary.manage
docker compose run --rm admin keys list
docker compose run --rm admin keys revoke 0123456789abcdef
~~~

Add `--merchant chikondi` (repeatable) to limit a key to some merchants, and `--days 90` to make it expire. The key is printed once. The gateway's database login can read keys but cannot create, change or revoke them.

A key that holds both `payout` and `beneficiary.manage` can pay any number, up to the merchant's spending limits (see below). Set limits for every merchant, and never give `policy.manage` to the key that pays out. Require a signed approval for large payouts.

## Addresses

| Request | Permission | Result |
| --- | --- | --- |
| `POST /v1/merchants/{id}/execute` | The command's kind | 202 with the payment. The body is a `Command` with an `idempotencyKey` |
| `GET /v1/merchants/{id}/transactions/{tx}` | `read` | The payment |
| `POST /v1/merchants/{id}/transactions/{tx}/resolve` | `review` | A person's `retry` or `abandon` decision, with a reason |
| `POST /v1/merchants/{id}/wallets` | `wallet.manage` | 201 with the wallet. Its `key` makes repeats safe |
| `GET /v1/merchants/{id}/wallets/{wallet}/balance` and `/statement` | `read` | Balance or statement lines |
| `GET /v1/merchants/{id}/limits` | `read` | The limits, and what is used in the current day, week and month |
| `PUT /v1/merchants/{id}/limits` | `policy.manage` | Replaces the limits. Send the current version as `expectedVersion`, or 0 the first time |
| `PUT /v1/merchants/{id}/beneficiaries/{id}` | `beneficiary.manage` | Registers a phone number and network. An ID keeps its number for good |
| `POST /hooks/shared-pawapay` | pawaPay's signature | Prompts a status lookup. Set this address in the pawaPay dashboard |

pawaPay takes its charge out of every collection. Each merchant therefore needs a wallet with the key `fees`, and collections must say `feeBearer: 'merchant'`. Members are credited in full and the charge comes out of `fees`. Keep it topped up, for example with a line in each collection's split. A shortfall is recorded as a deficit for review. Without that wallet a collection fails before anything is sent.

Errors are `{ error: { code, message, requestId, retryable } }`. 401 is a bad key, 403 a missing permission, 404 not found, 409 an idempotency conflict, 413 too large, 422 an invalid request and 503 a temporary failure. No status says what happened to a payment. After a 503 or a lost reply, repeat the request with the same idempotency key. A Momo 409 is a conflict. It never means "refused, nothing sent", which is what Tili's existing rail means by 409.

`createMomo` from `@momo/sdk` wraps these addresses. `preview`, budgets, grants, holds, approvals and automations are declared in the contracts but not served yet.

## Spending limits

~~~json
{ "currency": "MWK", "timezone": "Africa/Blantyre", "perPayout": "5000000", "daily": "20000000", "monthly": "200000000", "expectedVersion": 0 }
~~~

Amounts are in tambala, so this allows MWK 50,000 per payout, MWK 200,000 a day and MWK 2,000,000 a month. `weekly` runs from Monday. Leave one out for no limit of that kind, and set `perPayout` to 0 to stop new payouts. One that was already accepted may still go out for up to an hour.

- **A merchant without limits is not limited.**
- Limits cover all the merchant's wallets together, so moving money between wallets does not get around them. They do not cover several merchants together.
- They count payout amounts without fees. A payout counts from its reservation, in that period, until it is proven not to have been sent. Unknown, abandoned and later reversed payouts still count.
- A payout over a limit fails with `LIMIT_EXCEEDED` before anything is sent. To try again later, use a new idempotency key.
- Payouts in any other currency are refused once limits exist.
- Payouts reserved before spending limits were installed do not count.
- Every version is kept with the key that set it.

## Signed approvals

Set `approvalAbove` in the limits, and Momo refuses a larger payout unless Tili signed exactly that payout. Zero means every payout. A stolen API key alone then cannot make one. This only holds while the approval key is kept apart from the API key, such as in the service that counts the quorum.

Create the key where decisions are made. Momo needs only the public half.

~~~sh
openssl genpkey -algorithm ed25519 -out approval.pem
openssl pkey -in approval.pem -pubout -outform DER | openssl base64 -A
docker compose run --rm admin approvers add --app tili --name quorum --public-key <that text>
~~~

The last command prints the approver's ID. LibreSSL, which macOS ships as `openssl`, may not support Ed25519.

~~~ts
const approval = await signApproval({ id, privateKeyPem }, { merchantId, idempotencyKey, command, phone, network })
await momo.merchant(merchantId).execute({ ...command, idempotencyKey }, approval)
~~~

- The signature covers the whole command, the merchant, the idempotency key and the recipient's phone number and network. One approval makes at most one payment.
- Take `phone` and `network` from Tili's own verified record, not from Momo. It stops someone registering an approved recipient's ID with another number first.
- It is valid for an hour, or up to a day with `expiresAt`. It is checked when the payout is accepted. An accepted payout may still be sent up to an hour later, even if the approver is revoked meanwhile. A person with `review` may retry one that pawaPay has no record of later than that, but not above the current `perPayout`.
- A 403 with `APPROVAL_REQUIRED` or `APPROVAL_INVALID` stores nothing, so the same idempotency key can be sent again with a good approval. If the threshold drops just after a payout was accepted, the payment itself fails with `APPROVAL_REQUIRED`. That one needs a new idempotency key and approval.
- Other limits still apply to approved payouts, and several payouts just under the threshold need no approval. Set a daily limit too.
- A key with `policy.manage` can raise the threshold. Keep it as safe as the approval key.
- Revoke with `approvers revoke <id>`.

## Docker Compose

1. Point a domain at the server, and copy `.env.example` to `.env`.
2. Run `docker compose up -d --build`. This migrates the database, prepares the limited login, and starts the gateway, PostgreSQL and Caddy, which obtains the HTTPS certificate.
3. Create a key.

To update, pull the new version, run `docker compose build`, then `docker compose stop gateway`, then step 2 again. The old gateway must not run while the database is migrated. Requests fail for a few seconds, and payments continue from the database.

The first start marks the database as sandbox or production, and setup and the gateway refuse to use it for the other. Start production on its own server with its own `.env`, volumes and keys.

Docker's health check calls a private address in the gateway every minute, which also wakes any payment whose alarm was lost.

**One machine is one point of failure.** If its disk is lost, everything since the last off-machine backup is lost, including which payouts were sent. Before real money, use a managed PostgreSQL with point-in-time recovery, or continuous backups to another machine. Compose does not set this up. See [backups and restoring](backup.md).

There is no rate limit yet. Add one in front of the gateway before giving a key to anyone outside your own servers.
