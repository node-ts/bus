import { handlerFor } from '@node-ts/bus-core'
import { mysqlTransaction } from '@node-ts/bus-mysql'
import { ItemShipped, ShipItem } from './messages/index.js'

// #region handler
// The shipment is saved in the same transaction as the event, so ItemShipped is published if, and only if, the
// shipment is kept
export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    await mysqlTransaction(ctx).execute(
      'insert into shipments (item_id, customer_id) values (?, ?)',
      [itemId, customerId]
    )
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
// #endregion handler
