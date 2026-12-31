import { AggregateChange, defineRepository } from '@node-ts/ddd'
import { Client, orderStore } from './order-store.js'
import { NewOrder, OrderInvalid, OrderState, totalOf } from './order.js'

// #region domain
export type OrderEvent =
  | { readonly type: 'order-placed'; readonly total: number }
  | { readonly type: 'order-cancelled'; readonly reason: string }
  | { readonly type: 'cancellation-refused' }

type OrderChange = AggregateChange<OrderState, OrderEvent>

export const placeOrder = ({ id, lines }: NewOrder): OrderChange => {
  if (lines.length === 0) {
    throw new OrderInvalid('An order needs at least one line')
  }
  return {
    state: { id, lines, status: 'awaiting-payment' },
    events: [{ type: 'order-placed', total: totalOf(lines) }]
  }
}

export const cancelOrder = (
  order: OrderState,
  { reason }: { reason: string }
): OrderChange => {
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
export const orders = defineRepository<OrderState, OrderEvent, Client>({
  name: 'Order',
  store: orderStore
})
// #endregion repository
