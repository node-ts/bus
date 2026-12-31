import { Pool } from 'pg'

/** Stands in for whatever tells other services */
export interface Broker {
  publish(name: string, body: object): Promise<void>
}

// #region function
export const cancelOrder = async ({
  pool,
  broker,
  orderId
}: {
  pool: Pool
  broker: Broker
  orderId: string
}) => {
  const { rows } = await pool.query('select status from orders where id = $1', [
    orderId
  ])
  // A paid order can't be cancelled, and one that's cancelled already is done
  if (rows[0]?.status !== 'awaiting-payment') {
    return
  }
  await pool.query("update orders set status = 'cancelled' where id = $1", [
    orderId
  ])
  await broker.publish('order-cancelled', { orderId })
}
// #endregion function
