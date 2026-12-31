# Coordinator

`createCoordinator` from `@momo/core/coordinator` runs a command from registration to a posted journal, using a `Provider` such as [pawaPay](pawapay.md) and the [ledger](ledger.md). State lives in a `Map` you pass in and is lost on exit. The [engine](engine.md) runs it on durable storage.

```ts
const momo = createCoordinator({ ledger, connections, resolveBeneficiary, resolveNetwork, feeWallet, onAlert })
const { operationId } = await momo.accept(actor, idempotencyKey, command)
await momo.resume(operationId)
await momo.runDue() // Call on a timer. A Scheduler receives the next wake-up time.
await momo.notify('main', callbackRequest)
```

## Steps

| Status | Meaning | After a crash |
| --- | --- | --- |
| `created` | Registered, no source chosen | Plan again |
| `reserving` | Source, provider ID, fee, split and number frozen | Recover the same hold |
| `submitting` | Saved just before the send | Ask for status, never send again |
| `processing`, `unknown` | Waiting for the provider | Ask for status |
| `posting` | Provider result saved | Post again, which returns the same journal |
| `completed`, `failed`, `reversed` | Finished | Nothing |
| `review` | Needs a person | Keep checking every 6 hours, unless the payment could not be posted |

## Rules

- **One operation per key.** The operation ID is derived from the tenant and idempotency key. The same key with a different command throws `CONFLICT`.
- **Repeatable provider IDs.** Each is derived from the operation, plan version and source. A replay from the same source and plan version sends the same ID, and the provider ignores the duplicate. After restoring a backup, follow the [restore procedure](engine.md#backup-and-restore), because the source can change.
- **Frozen plans.** Templates, rounding, the beneficiary number, network, source, provider ID, rate card version and fee estimate are fixed before sending. A new source gets a new plan and provider ID.
- **Choosing a source.** Each source must be permitted, support the operation, have a rate, stay within `maxFee` and hold enough money. One source must fund the whole payout. A connected account also needs its live provider balance. `priority` is the configured order. `cheapest` and `highest-balance` are supported.
- **Fallback.** Another source is tried only for a payout refused in reply to its first send, or never sent. A refusal or failure found by a later lookup ends the operation. Collections never move to another source.
- **Polling.** Status is checked after 5 seconds, then at doubling intervals up to an hour. Callbacks only trigger a check. A callback for a finished payment is checked until the provider answers, with a `review` alert each day it does not.
- **Review.** A payment unresolved 24 hours after sending goes to `review` with its hold intact. A person can then call `resolve` to `retry` with the same provider ID or `abandon` it. `resolve` asks the provider again first and applies the decision only if it still has no record. Otherwise it returns `applied: false` and carries on with the new result. Abandoning releases the money and accepts the risk that the payment arrives later. Abandoned payments are checked every 6 hours for 30 days, and an arrival raises `late-payment`. The decision, person and reason are recorded. A second decision is refused until the first has finished.
- **Long outages.** An operation not sent within an hour of being accepted fails as `EXPIRED`. After a shorter gap it is planned again.
- **Alerts.** `onAlert` reports `review`, `deficit`, `fee-wallet-low` (under ten more payments of that size), `late-payment` and `stale-attempt`. A crash can repeat an alert.

## Not here yet

- A payment the provider keeps reporting as in progress has no manual exit. It stays in `review` with its hold until the provider decides.
- `notify` and `runDue` scan every operation in the store. In the engine each store holds one.
- Authorization, policies, approvals and budgets (M07, M08). `accept` trusts its actor, and `resolve` does not check who decides.
- More than one coordinator on a plain `Map`. Shared storage must refuse a save whose `revision` does not follow the stored one, as the engine's does.
- Refunds and settlements (M11), payouts from an earlier reservation, split payouts and the `fastest` strategy. These are rejected.
- A payout that arrives after being abandoned has no hold to post against. It stays in `review` for manual correction.
- Provider amount limits are not checked before sending. The provider's refusal covers them.
