import { createGateway } from '@momo/gateway'

const { app, internal, objects } = createGateway()
export default app
export { internal }
export const { LedgerObject, TransactionObject } = objects
