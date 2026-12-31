import { Bus, defaultRecoverability } from '@node-ts/bus-core'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { cancelOrderHandler, paymentReceivedHandler } from './order-handlers.js'
import { orderRepository } from './order-repository.js'
import { orderStore } from './order-store.js'
import { orderWorkflow } from './order-workflow.js'
import { OrderAlreadyPaid } from './order.js'

export const configureBus = (persistence: PostgresPersistence) => {
  // #region configure
  const orders = orderRepository(orderStore)

  const bus = Bus.configure()
    .withPersistence(persistence)
    .withOutbox()
    .withHandler(cancelOrderHandler(orders), paymentReceivedHandler(orders))
    // #endregion configure
    .withWorkflow(orderWorkflow)
  return bus
}

// #region unrecoverable
export const recoverability = defaultRecoverability({
  // Trying again can't make a paid order unpaid
  unrecoverable: [OrderAlreadyPaid]
})
// #endregion unrecoverable
