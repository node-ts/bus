import { AggregateChange, AggregateStore, defineRepository } from '@node-ts/ddd'
import * as messages from './messages.js'
import { OrderInvalid, OrderLine, OrderState, totalOf } from './order.js'

// #region domain
export type OrderEvent =
  | { readonly type: 'order-placed'; readonly total: number }
  | { readonly type: 'order-cancelled'; readonly reason: string }
  | { readonly type: 'cancellation-refused' }

type OrderChange = AggregateChange<OrderState, OrderEvent>

export const placeOrder = (
  id: string,
  lines: readonly OrderLine[]
): OrderChange => {
  if (lines.length === 0) {
    throw new OrderInvalid('An order needs at least one line')
  }
  return {
    state: { id, lines, status: 'awaiting-payment' },
    events: [{ type: 'order-placed', total: totalOf(lines) }]
  }
}

export const cancelOrder = (order: OrderState, reason: string): OrderChange => {
  if (order.status === 'paid') {
    return { state: order, events: [{ type: 'cancellation-refused' }] }
  }
  if (order.status !== 'awaiting-payment') {
    return { state: order, events: [] }
  }
  return {
    state: { ...order, status: 'cancelled' },
    events: [{ type: 'order-cancelled', reason }]
  }
}
// #endregion domain

// #region repository
export const orderRepository = (store: AggregateStore<OrderState>) =>
  defineRepository<OrderState, OrderEvent>({
    name: 'Order',
    store,
    publish: {
      'order-placed': ({ total }, { id }) =>
        messages.OrderPlaced({ orderId: id, total }),
      'order-cancelled': (_event, { id }) =>
        messages.OrderCancelled({ orderId: id }),
      'cancellation-refused': (_event, { id }) =>
        messages.CancellationRefused({ orderId: id })
    }
  })
// #endregion repository
