import { quoteFee } from '@momo/core/fees'
import { malawi } from '@momo/pawapay/rates'
import { money } from '@momo/sdk'

/** MWK 499.50 leaves the group's fee wallet. Members are still credited MWK 15,000. */
export const collectionFee = () => quoteFee(malawi, { network: 'AIRTEL_MWI', kind: 'collection', amount: money('15000', 'MWK') })
