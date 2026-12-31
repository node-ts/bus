import { AggregateStore, Changed, defineRepository } from '@node-ts/ddd'
import * as messages from './messages.js'
import {
  OrderAlreadyPaid,
  OrderHasNoLines,
  OrderLine,
  OrderState,
  totalOf
} from './order.js'

// #region domain
export type OrderEvent =
  | { readonly type: 'order-placed'; readonly total: number }
  | { readonly type: 'order-cancelled'; readonly reason: string }

type ChangedOrder = Changed<OrderState, OrderEvent>

export const placeOrder = (
  id: string,
  lines: readonly OrderLine[]
): ChangedOrder => {
  if (lines.length === 0) {
    throw new OrderHasNoLines('An order needs at least one line')
  }
  return {
    state: { id, lines, status: 'awaiting-payment' },
    events: [{ type: 'order-placed', total: totalOf(lines) }]
  }
}

export const cancelOrder = (
  order: OrderState,
  reason: string
): ChangedOrder => {
  if (order.status === 'paid') {
    throw new OrderAlreadyPaid("A paid order can't be cancelled")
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
        messages.OrderCancelled({ orderId: id })
    }
  })
// #endregion repository
