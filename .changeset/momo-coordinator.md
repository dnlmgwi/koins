---
"@momo/contracts": minor
"@momo/core": minor
"@momo/pawapay": minor
---

Add the payment coordinator with frozen plans, source selection, crash recovery, polling and human review. Payout requests now carry the frozen phone number, so the pawaPay adapter no longer takes resolveBeneficiary. Lookups report not-found separately. Wallets repay their own deficits from new money.
