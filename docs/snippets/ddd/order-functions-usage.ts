import { BusInstance, handlerFor } from '@node-ts/bus-core'
import { deepStrictEqual } from 'node:assert/strict'
import * as messages from './messages.js'
import { cancelOrder, orderRepository, placeOrder } from './order-functions.js'
import { OrderLine } from './order.js'

type Orders = ReturnType<typeof orderRepository>

// #region handler
export const cancelOrderHandler = (orders: Orders) =>
  handlerFor(
    messages.CancelOrder,
    async ({ orderId, reason }, _attributes, ctx) => {
      await orders.change(ctx, orderId, order => cancelOrder(order, reason))
    }
  )
// #endregion handler

export const place = async (
  bus: BusInstance,
  orders: Orders,
  orderId: string,
  lines: OrderLine[]
): Promise<void> => {
  // #region add
  await bus.transaction(async ctx =>
    orders.add(ctx, placeOrder(orderId, lines))
  )
  // #endregion add
}

export const testFunctions = (): void => {
  // #region test
  const { state } = placeOrder('order-1', [
    { sku: 'kettle', quantity: 2, unitPrice: 4_500 }
  ])

  deepStrictEqual(cancelOrder(state, 'Too expensive'), {
    state: { ...state, status: 'cancelled' },
    events: [{ type: 'order-cancelled', reason: 'Too expensive' }]
  })
  // #endregion test
}
