import { defineRepository } from '@node-ts/ddd'
import { inTransaction } from '../in-transaction.js'
import { orderStore } from '../order-store.js'
import { tryAgain } from '../try-again.js'
import { Order } from './order.js'
import { OrderRequest } from './start.js'

// #region repository
export const orders = defineRepository({
  name: 'Order',
  aggregate: Order,
  store: orderStore
})

/** Changes an order, and tells others what happened */
const changeOrder = async (
  { pool, broker, orderId }: OrderRequest,
  change: (order: Order) => void
) => {
  const { events } = await tryAgain(() =>
    inTransaction(pool, client => orders.change(client, orderId, change))
  )
  for (const { type, ...fields } of events) {
    await broker.publish(type, { orderId, ...fields })
  }
}
// #endregion repository

// #region functions
/** A customer cancels */
export const cancelOrder = async ({
  reason,
  ...request
}: OrderRequest & { reason: string }) =>
  changeOrder(request, order => order.cancel({ reason }))

/** The payment provider says that the customer has paid */
export const receivePayment = async (request: OrderRequest) =>
  changeOrder(request, order => order.pay())
// #endregion functions
