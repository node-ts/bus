import { handlerFor } from '@node-ts/bus-core'
import { Repository } from '@node-ts/ddd'
import * as messages from './messages.js'
import { Order } from './order.js'

// #region handlers
// #region cancel
export const cancelOrderHandler = (orders: Repository<Order>) =>
  handlerFor(
    messages.CancelOrder,
    async ({ orderId, reason }, _attributes, ctx) => {
      await orders.change(ctx, orderId, order => order.cancel(reason))
    }
  )
// #endregion cancel

export const paymentReceivedHandler = (orders: Repository<Order>) =>
  handlerFor(
    messages.PaymentReceived,
    async ({ orderId }, _attributes, ctx) => {
      await orders.change(ctx, orderId, order => order.pay())
    }
  )
// #endregion handlers
