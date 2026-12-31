import { AggregateAlreadyExists } from '@node-ts/ddd'
import { Pool } from 'pg'
import { inTransaction } from './in-transaction.js'
import { orders } from './order-repository.js'
import { Order, OrderInvalid, OrderLine } from './order.js'

// #region route
/** PUT /orders/:orderId, where the client makes up the id */
export const putOrder = async (
  pool: Pool,
  orderId: string,
  lines: OrderLine[]
): Promise<Response> => {
  try {
    await inTransaction(pool, client =>
      orders.add(client, Order.place({ id: orderId, lines }))
    )
    return new Response(null, { status: 201 })
  } catch (error) {
    // Nothing was saved
    if (error instanceof OrderInvalid) {
      return new Response(error.message, { status: 422 })
    }
    if (error instanceof AggregateAlreadyExists) {
      return new Response(error.message, { status: 409 })
    }
    throw error
  }
}
// #endregion route
