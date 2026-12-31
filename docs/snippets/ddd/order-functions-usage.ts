import { deepStrictEqual } from 'node:assert/strict'
import { Pool } from 'pg'
import { inTransaction } from './in-transaction.js'
import { cancelOrder, orders, placeOrder } from './order-functions.js'
import { OrderLine } from './order.js'

export const placeAndCancel = async ({
  pool,
  orderId,
  lines,
  reason
}: {
  pool: Pool
  orderId: string
  lines: OrderLine[]
  reason: string
}) => {
  // #region use
  await inTransaction(pool, async client => {
    await orders.add(client, placeOrder({ id: orderId, lines }))
    await orders.change(client, orderId, order =>
      cancelOrder(order, { reason })
    )
  })
  // #endregion use
}

export const testFunctions = (): void => {
  // #region test
  const { state } = placeOrder({
    id: 'order-1',
    lines: [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
  })

  deepStrictEqual(cancelOrder(state, { reason: 'Too expensive' }), {
    state: { ...state, status: 'cancelled' },
    events: [{ type: 'order-cancelled', reason: 'Too expensive' }]
  })
  // #endregion test
}
