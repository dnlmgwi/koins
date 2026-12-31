# pawaPay V2 adapter

`@momo/pawapay` implements the `Provider` port for one connection. It keeps no durable state. The caller owns idempotency, holds and recovery. Checked against the Postman collection and the [published V2 reference](https://docs.pawapay.io/v2/api-reference/payouts/initiate-payout) on 2026-12-28. Automated tests use simulated responses. See the [sandbox evidence](pawapay.md#sandbox-evidence).

```ts
import { createPawaPay } from '@momo/pawapay'

const pawapay = createPawaPay({
  token: process.env.PAWAPAY_TOKEN ?? '',
  environment: 'sandbox',
  connectionId: 'shared-pawapay',
  notifications: { callbackUrl: 'https://merchant.example/hooks/pawapay' },
})
```

## Outcomes

| Evidence | Observation |
| --- | --- |
| Invalid request, wrong connection | Throws `PawaPayError` before any send |
| `ACCEPTED`, `DUPLICATE_IGNORED` | `pending` |
| HTTP 200 `REJECTED` echoing our ID | `refused` with the provider code |
| `REJECTED` with `UNKNOWN_ERROR`, any other HTTP status, timeout, malformed reply | `unknown` |
| Lookup `NOT_FOUND` | `unknown` with reason `not-found` |
| Lookup incomplete or mismatched | `unknown` |
| Lookup `COMPLETED` or `FAILED` matching ID, reference, amount, currency, phone and network | `paid` or `failed` |

`failed`, or `refused` on the first send of an ID, justifies a fallback. After an `unknown` result, a refused retry proves nothing about the earlier send, so only `status` can settle it. The [coordinator](coordinator.md) enforces this.

HTTP 400 and 401 replies, and rejections that echo a null ID, stay `unknown` even though pawaPay likely created nothing. Their lookups then return `NOT_FOUND`, which also stays `unknown`. pawaPay's payout guide treats that as failed. Momo does not, because a late arrival would cause a second payment. To resolve one, resubmit with the same ID, which pawaPay documents as idempotent, or send it to manual review. pawaPay reports no reversal state in V2, so the adapter never returns `reversed`.

The payout request carries the beneficiary number, frozen when the payout was planned.

Callbacks are signature-checked, then returned as a lookup hint without a status. Confirm with `status`. pawaPay does not state whether retried callbacks receive a new signature, so an expired redelivery is rejected. Polling must cover missed callbacks. Verification throws `INVALID_NOTIFICATION` for a bad callback and another `PawaPayError` code when keys cannot be fetched. After a failed fetch, callbacks with an uncached key fail for up to a minute, so answer those with a retryable status.

## Endpoint inventory

| V2 endpoint | State |
| --- | --- |
| Deposits, payouts, refunds: initiate and status | Implemented |
| Predict provider, active configuration, wallet balances, public keys | Implemented under `discovery` |
| Provider availability | Not implemented. Active configuration carries the same status |
| Resend callback for deposits, payouts, refunds | Not implemented. Status lookup recovers the same fact |
| Bulk payouts, cancel enqueued payout | Not implemented. Settlement batches belong to M11 |
| Checkouts, payment page | Not implemented |
| Statements | Not implemented. Needed for M11 reconciliation |
| Remittances | Not implemented. No Momo command |
| Signed outbound requests | Not implemented. Leave "Only accept signed requests" off, otherwise sends are rejected and read as `unknown` |

This is not full collection parity.

## Sandbox evidence

On 2026-12-28 one deposit, one payout and one refund on `AIRTEL_MWI` completed in the pawaPay sandbox and were confirmed as `paid`. Repeat it with a sandbox token in `.env`. Each run sends three sandbox payments.

```sh
node --env-file=.env checks/pawapay-sandbox.ts
```

- All three lookups returned `clientReferenceId`, although the published payout and refund schemas omit it. The adapter keeps requiring it.
- All three returned `providerTransactionId`. The schema marks it optional, and `COMPLETED` without it stays `unknown`.
- The refund lookup did not return `depositId`, so the original deposit is bound only through our refund ID and reference.
- Active configuration and wallet balances parsed. The published configuration examples disagree with the schema, so several shapes are accepted.

### Fees

pawaPay deducts merchant-paid fees from the wallet. Its [payout guide](https://docs.pawapay.io/v2/docs/payouts) says fees come out of the wallet when a payout completes, and its deposit guide says they come out of the collected amount afterwards. Neither lookups nor callbacks were found to report the fee. [Statements](https://docs.pawapay.io/dashboard/finances/statements) list operator and pawaPay fees as separate lines.

The sandbox agrees. The three payments above should have raised the balance by MWK 300.00 without fees. It rose by MWK 277.85, so MWK 22.15 was deducted. The published Airtel Malawi rates predict about MWK 22.17, assuming refunds are charged like payouts. The rounding rule is unknown, so a calculated fee is an estimate until a statement confirms it.

Not yet exercised live: signed callbacks, failed, rejected and duplicate payments, other networks and production.
