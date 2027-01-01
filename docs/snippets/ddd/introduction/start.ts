import { Pool } from 'pg'
import { totalOf } from '../order.js'

/** Stands in for whatever tells other services */
export interface Broker {
  publish(name: string, body: object): Promise<void>
}

export interface OrderRequest {
  pool: Pool
  broker: Broker
  orderId: string
}

// #region functions
/** A customer cancels */
export const cancelOrder = async ({
  pool,
  broker,
  orderId,
  reason
}: OrderRequest & { reason: string }) => {
  const { rows } = await pool.query('select status from orders where id = $1', [
    orderId
  ])
  // 1. Every function that changes an order has rules like this one
  if (rows[0].status !== 'awaiting-payment') {
    // 2. It's easy to forget to tell someone: a paid order isn't cancelled, and nobody hears that
    return
  }
  // 3. The order may have changed since it was read
  await pool.query("update orders set status = 'cancelled' where id = $1", [
    orderId
  ])
  // 4. If the broker is down, this is lost
  await broker.publish('OrderCancelled', { orderId, reason })
}

/** The payment provider says that the customer has paid */
export const receivePayment = async ({
  pool,
  broker,
  orderId
}: OrderRequest) => {
  const { rows } = await pool.query(
    'select status, lines from orders where id = $1',
    [orderId]
  )
  const { status, lines } = rows[0]
  // 1. The same rules again, from the other side
  if (status === 'awaiting-payment') {
    // 3. And the same gap
    await pool.query("update orders set status = 'paid' where id = $1", [
      orderId
    ])
    await broker.publish('OrderPaid', { orderId })
  } else if (status === 'cancelled') {
    // The money came too late, so it goes back
    await pool.query("update orders set status = 'refund-due' where id = $1", [
      orderId
    ])
    await broker.publish('RefundDue', { orderId, amount: totalOf(lines) })
  }
}
// #endregion functions
