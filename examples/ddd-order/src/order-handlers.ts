import { handlerFor } from '@node-ts/bus-core'
import type { Repository } from '@node-ts/ddd'
import * as messages from './messages.js'
import type { Order } from './order.js'

export const cancelOrderHandler = (orders: Repository<Order>) =>
  handlerFor(
    messages.CancelOrder,
    async ({ orderId, reason }, _attributes, ctx) => {
      await orders.change(ctx, orderId, order => order.cancel(reason))
    }
  )

export const paymentReceivedHandler = (orders: Repository<Order>) =>
  handlerFor(
    messages.PaymentReceived,
    async ({ orderId }, _attributes, ctx) => {
      await orders.change(ctx, orderId, order => order.pay())
    }
  )
