# Reference ledger

`createLedger` from `@momo/core/ledger` holds the rules for the `Ledger` port plus the wallet directory. It keeps everything in memory unless you pass a `LedgerStore`, so never use the default for real balances. The [engine](engine.md) supplies one backed by PostgreSQL.

## Accounts

Postings balance per connection and currency.

| Account | Meaning | Increases on |
| --- | --- | --- |
| Clearing | Cash at the provider, shared by merchants on the connection | Debit |
| Wallet | Money owed to one merchant wallet | Credit |
| Deficit | Money the provider took that the merchant's wallets could not cover | Debit |

Posted journals are never edited. Balances are projections that can be rebuilt from `journals()`.

## Rules

- **Evidence.** Collections and payouts post only with `Provider.status` evidence matching the kind, connection, provider ID, reference and exact amount. Collections also match the phone number. The ledger trusts its caller to supply genuine evidence.
- **Identity.** An operation has at most one `posted` and one `reversed` journal. A replay returns the first result. A changed request throws `CONFLICT`. One provider payment settles one operation.
- **Holds.** Legs must equal the amount plus `maxFee` and come from wallets the payout names. All legs are held or none. Dispatch binds one provider attempt. After that the hold ignores expiry and is released only by that attempt's `refused` or `failed` result, or `notSent` when the first submit threw before any I/O. Expiry is stored once seen, so a clock step cannot undo it. A new plan needs every earlier hold released or expired.
- **Capture.** Selected wallets pay their named amounts, then the fee. Other scopes pay in leg order. The rest becomes available again. A fee above the hold throws for review.
- **Fees.** Every external posting needs a fee, either reported by the provider or passed as `estimatedFee`. A missing fee is rejected, never read as zero. `quoteFee` in `@momo/core/fees` estimates from a versioned rate card and rounds up. A merchant-borne collection fee is charged to `feeWalletId`, so members are credited in full. If that wallet is short, the rest becomes a deficit. Customer-borne collections must state a zero fee.
- **Deficits.** Each shortfall belongs to the wallet that caused it. After every posting or release, that wallet repays its own deficit from money that is free, in a separate `recovered` journal. Repayment never uses held money or another wallet, and it ignores the protected `minimum`. To clear one sooner, transfer money into the wallet. `deficits(project)` lists what is still owed, for alerts.
- **Pool.** A reservation also needs enough clearing cash on the connection after all merchants' holds, and enough of the merchant's own money to cover its deficit there. Dispatch checks the deficit and the pool's cash again. If either fails, release the hold, because it still blocks the pool. Money already sent when a reversal arrives can still leave the pool short, which needs review.
- **Connections.** A connected account has one owner. Other merchants cannot see or use it.
- **Reversal.** A collection reversal follows the original lines, never touches holds and records any shortfall as a deficit. A payout reversal credits the original legs with the principal and any returned fee. A reversal seen before the payment records both and needs `chargedFee`, the fee originally taken.
- **Hierarchy.** Moves reject cycles, other tenants, currency changes, stale versions and trees with active holds. A wallet `minimum` is protected from transfers and payouts, but not from reversals.

## Not here yet

- Spending limits per merchant are checked when a payout is reserved. See [spending limits](deploy.md#spending-limits). Hidden-child filtering and other policies belong to M08. `balance` always returns full visibility.
- Refunds and settlements are rejected until M11.
- Estimated fees are not yet corrected. pawaPay deducts fees but reports none per payment, so M11 must reconcile them against statements. See the [fee evidence](pawapay.md).
- Fees reduce clearing with the principal. There is no separate fee account.
- A provider ID is claimed by the first operation that uses it on a connection, so the coordinator must generate them.
- There is no suspense account. Unmatched cash throws, and the coordinator sends the operation to review.
- The ledger cannot see withdrawals made outside Momo. The coordinator checks a connected account's live balance before reserving.
- Money freed by an expired hold repays a deficit at the merchant's next posting or release, not at the moment of expiry.
- A deficit that no new money covers needs a person to recover or write it off. There is no write-off operation.
- Lookups scan all holds and journals.
