import { Order } from './order.js'
import { OrderRequest } from './start.js'

export const cancelOrder = async ({
  pool,
  broker,
  orderId,
  reason
}: OrderRequest & { reason: string }) => {
  const { rows } = await pool.query(
    'select id, lines, status from orders where id = $1',
    [orderId]
  )
  // #region cancel
  const order = new Order(rows[0])
  order.cancel({ reason })
  if (order.state.status !== rows[0].status) {
    await pool.query('update orders set status = $2 where id = $1', [
      orderId,
      order.state.status
    ])
  }
  for (const { type, ...fields } of order.events) {
    await broker.publish(type, { orderId, ...fields })
  }
  // #endregion cancel
}

export const receivePayment = async ({
  pool,
  broker,
  orderId
}: OrderRequest) => {
  const { rows } = await pool.query(
    'select id, lines, status from orders where id = $1',
    [orderId]
  )
  const order = new Order(rows[0])
  order.pay()
  if (order.state.status !== rows[0].status) {
    await pool.query('update orders set status = $2 where id = $1', [
      orderId,
      order.state.status
    ])
  }
  for (const { type, ...fields } of order.events) {
    await broker.publish(type, { orderId, ...fields })
  }
}
