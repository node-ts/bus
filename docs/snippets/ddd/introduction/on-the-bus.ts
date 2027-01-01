import { handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { busStore, defineRepository } from '@node-ts/ddd'
import * as messages from '../messages.js'
import { orderStore } from '../order-store.js'
import { Order } from './order.js'

// #region repository
export const orders = defineRepository({
  name: 'Order',
  aggregate: Order,
  store: busStore(orderStore, postgresTransaction),
  publish: {
    OrderPaid: (_event, { id }) => messages.OrderPaid({ orderId: id }),
    // Why it was cancelled stays in this service
    OrderCancelled: (_event, { id }) =>
      messages.OrderCancelled({ orderId: id }),
    CancellationRefused: (_event, { id }) =>
      messages.CancellationRefused({ orderId: id }),
    RefundDue: ({ amount }, { id }) =>
      messages.RefundDue({ orderId: id, amount })
  }
})
// #endregion repository

// #region functions
/** A customer cancels */
export const cancelOrder = handlerFor(
  messages.CancelOrder,
  async ({ orderId, reason }, _attributes, ctx) => {
    await orders.change(ctx, orderId, order => order.cancel({ reason }))
  }
)

/** The payment provider says that the customer has paid */
export const receivePayment = handlerFor(
  messages.PaymentReceived,
  async ({ orderId }, _attributes, ctx) => {
    await orders.change(ctx, orderId, order => order.pay())
  }
)
// #endregion functions
