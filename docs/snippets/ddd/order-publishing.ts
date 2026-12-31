import { AggregateStore, BusContext, defineRepository } from '@node-ts/ddd'
import * as messages from './messages.js'
import { Order, OrderState } from './order.js'

// #region repository
export const orderRepository = (
  store: AggregateStore<OrderState, BusContext>
) =>
  defineRepository({
    name: 'Order',
    aggregate: Order,
    store,
    publish: {
      OrderPlaced: ({ total }, { id }) =>
        messages.OrderPlaced({ orderId: id, total }),
      OrderPaid: (_event, { id }) => messages.OrderPaid({ orderId: id }),
      // Why it was cancelled stays in this service
      OrderCancelled: (_event, { id }) =>
        messages.OrderCancelled({ orderId: id }),
      CancellationRefused: (_event, { id }) =>
        messages.CancellationRefused({ orderId: id }),
      RefundDue: ({ amount }, { id }) =>
        messages.RefundDue({ orderId: id, amount }),
      NoteChanged: 'private'
    }
  })
// #endregion repository
