import { createGateway } from '@momo/gateway'

// The real gateway, except that pawaPay's address is replaced by the simulated one. Never deploy it.
declare const RAIL_URL: string
const { app, internal, objects } = createGateway((url, init) => fetch(String(url).replace('https://api.sandbox.pawapay.io', RAIL_URL), init))
export default app
export { internal }
export const { LedgerObject, TransactionObject } = objects
