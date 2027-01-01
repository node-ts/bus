import { OrderState, totalOf } from '../order.js'
import { OrderRequest } from './start.js'

// #region order
export class Order {
  state: OrderState

  constructor(state: OrderState) {
    this.state = state
  }

  cancel(): void {
    if (this.state.status === 'awaiting-payment') {
      this.state = { ...this.state, status: 'cancelled' }
    }
  }

  pay(): void {
    if (this.state.status === 'awaiting-payment') {
      this.state = { ...this.state, status: 'paid' }
    } else if (this.state.status === 'cancelled') {
      // The money came too late, so it goes back
      this.state = { ...this.state, status: 'refund-due' }
    }
  }
}
// #endregion order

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
  order.cancel()
  if (order.state.status === rows[0].status) {
    return
  }
  await pool.query('update orders set status = $2 where id = $1', [
    orderId,
    order.state.status
  ])
  // #endregion cancel
  await broker.publish('OrderCancelled', { orderId, reason })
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
  if (order.state.status === rows[0].status) {
    return
  }
  await pool.query('update orders set status = $2 where id = $1', [
    orderId,
    order.state.status
  ])
  if (order.state.status === 'paid') {
    await broker.publish('OrderPaid', { orderId })
  } else {
    await broker.publish('RefundDue', {
      orderId,
      amount: totalOf(order.state.lines)
    })
  }
}
