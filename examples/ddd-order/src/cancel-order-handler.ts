import { handlerFor } from '@node-ts/bus-core'
import type { Repository } from '@node-ts/ddd'
import { CancelOrder } from './messages.js'
import type { Order } from './order.js'

export const cancelOrderHandler = (orders: Repository<Order>) =>
  handlerFor(CancelOrder, async ({ orderId, reason }, _attributes, ctx) => {
    await orders.change(ctx, orderId, order => order.cancel(reason))
  })
