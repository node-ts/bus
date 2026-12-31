import { handlerFor } from '@node-ts/bus-core'
import { Pool } from 'pg'
import * as messages from './messages.js'

// #region handler
export const cancelOrderHandler = (pool: Pool) =>
  handlerFor(messages.CancelOrder, async ({ orderId }, _attributes, ctx) => {
    const { rows } = await pool.query(
      'select status from orders where id = $1',
      [orderId]
    )
    // A paid order can't be cancelled, and one that's cancelled already is done
    if (rows[0]?.status !== 'awaiting-payment') {
      return
    }
    await pool.query("update orders set status = 'cancelled' where id = $1", [
      orderId
    ])
    await ctx.publish(messages.OrderCancelled({ orderId }))
  })
// #endregion handler
