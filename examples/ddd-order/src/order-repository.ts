import { defineRepository, type AggregateStore } from '@node-ts/ddd'
import * as messages from './messages.js'
import { Order, type OrderState } from './order.js'

export const orderRepository = (store: AggregateStore<OrderState>) =>
  defineRepository<Order>({
    name: 'Order',
    aggregate: Order,
    store,
    publish: {
      OrderPlaced: ({ total }, { id }) =>
        messages.OrderPlaced({ orderId: id, total }),
      // Why it was cancelled is nobody else's business
      OrderCancelled: (_event, { id }) =>
        messages.OrderCancelled({ orderId: id }),
      CancellationRefused: (_event, { id }) =>
        messages.CancellationRefused({ orderId: id }),
      RefundDue: ({ amount }, { id }) =>
        messages.RefundDue({ orderId: id, amount }),
      OrderPaid: 'private'
    }
  })
