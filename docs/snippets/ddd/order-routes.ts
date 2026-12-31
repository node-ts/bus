import { AggregateAlreadyExists, AggregateNotFound } from '@node-ts/ddd'
import { Pool } from 'pg'
import { inTransaction } from './in-transaction.js'
import { orders } from './order-repository.js'
import { Order, OrderInvalid, OrderLine } from './order.js'
import { tryAgain } from './try-again.js'

// #region route
/** PUT /orders/:orderId, where the client makes up the id */
export const putOrder = async ({
  pool,
  orderId,
  lines
}: {
  pool: Pool
  orderId: string
  lines: OrderLine[]
}): Promise<Response> => {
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

// #region cancel
/** POST /orders/:orderId/cancellation */
export const postCancellation = async ({
  pool,
  orderId,
  reason
}: {
  pool: Pool
  orderId: string
  reason: string
}): Promise<Response> => {
  try {
    // #region try-again
    const { events } = await tryAgain(() =>
      inTransaction(pool, client =>
        orders.change(client, orderId, order => order.cancel({ reason }))
      )
    )
    // #endregion try-again
    if (events.some(event => event.type === 'CancellationRefused')) {
      return new Response('The order is paid for', { status: 409 })
    }
    return new Response(null, { status: 204 })
  } catch (error) {
    if (error instanceof AggregateNotFound) {
      return new Response(error.message, { status: 404 })
    }
    throw error
  }
}
// #endregion cancel
