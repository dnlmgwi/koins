import type { RateCard } from '@momo/core/fees'

// pawaPay "Paid by you" pricing for Malawi, copied from the dashboard on 2026-12-28.
// Operator and pawaPay shares are added together. Refund rates were not listed, so they are absent.
export const malawi: RateCard = {
  version: 'pawapay-mwi-merchant-2026-12-28',
  rates: [
    { network: 'AIRTEL_MWI', kind: 'collection', partsPerMillion: 33_300 },
    { network: 'AIRTEL_MWI', kind: 'payout', partsPerMillion: 27_625 },
    { network: 'TNM_MWI', kind: 'collection', partsPerMillion: 30_000 },
    { network: 'TNM_MWI', kind: 'payout', partsPerMillion: 27_625 },
  ],
}
