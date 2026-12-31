import { Order, store } from './quick-start-store.js'

// #region bus
import { handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { busStore, defineRepository } from '@node-ts/ddd'
import * as messages from './messages.js'

export const orders = defineRepository({
  name: 'Order',
  aggregate: Order,
  // The same queries, in the transaction that the bus opens for each message
  store: busStore(store, postgresTransaction),
  // What other services are told. If you forget an event, it doesn't compile.
  publish: {
    OrderCancelled: (_event, { id }) => messages.OrderCancelled({ orderId: id })
  }
})

export const cancelOrderHandler = handlerFor(
  messages.CancelOrder,
  async ({ orderId, reason }, _attributes, ctx) => {
    await orders.change(ctx, orderId, order => order.cancel({ reason }))
  }
)
// #endregion bus
