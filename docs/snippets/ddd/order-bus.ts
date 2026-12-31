import { Bus, BusInstance } from '@node-ts/bus-core'
import { PostgresPersistence, postgresTransaction } from '@node-ts/bus-postgres'
import { BusContext, contextStore, Repository } from '@node-ts/ddd'
import { cancelOrderHandler, paymentReceivedHandler } from './order-handlers.js'
import { orderRepository } from './order-publishing.js'
import { orderStore } from './order-store.js'
import { orderWorkflow } from './order-workflow.js'
import { NewOrder, Order } from './order.js'

export const configureBus = (persistence: PostgresPersistence) => {
  // #region configure
  const orders = orderRepository(contextStore(orderStore, postgresTransaction))

  const bus = Bus.configure()
    .withPersistence(persistence)
    .withOutbox()
    .withHandler(cancelOrderHandler(orders), paymentReceivedHandler(orders))
    // #endregion configure
    .withWorkflow(orderWorkflow)
  return bus
}

export const placeOrder = async (
  bus: BusInstance,
  orders: Repository<Order, BusContext>,
  { id, lines }: NewOrder
) => {
  // #region transaction
  await bus.transaction(ctx => orders.add(ctx, Order.place({ id, lines })))
  // #endregion transaction
}
