import { defineRepository } from '@node-ts/ddd'
import { Pool } from 'pg'
import { inTransaction } from './in-transaction.js'
import { orderStore } from './order-store.js'
import { Order } from './order.js'

// #region repository
export const orders = defineRepository({
  name: 'Order',
  aggregate: Order,
  store: orderStore
})
// #endregion repository

export const cancelOrder = async ({
  pool,
  orderId,
  reason
}: {
  pool: Pool
  orderId: string
  reason: string
}) => {
  // #region change
  const { state, events } = await inTransaction(pool, client =>
    orders.change(client, orderId, order => order.cancel({ reason }))
  )
  // #endregion change
  return { state, events }
}

export const cancelOrderWithAudit = async ({
  pool,
  orderId,
  reason
}: {
  pool: Pool
  orderId: string
  reason: string
}) => {
  // #region audit
  await inTransaction(pool, async client => {
    const { events } = await orders.change(client, orderId, order =>
      order.cancel({ reason })
    )
    for (const event of events) {
      await client.query('insert into order_events values ($1, $2)', [
        orderId,
        JSON.stringify(event)
      ])
    }
  })
  // #endregion audit
}
