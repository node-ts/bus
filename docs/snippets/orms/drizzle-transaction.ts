import { BusInstance } from '@node-ts/bus-core'
import { pgTable, text } from 'drizzle-orm/pg-core'
import { ItemPurchased } from '../messages/index.js'
import { transactionDb } from './drizzle.js'

const purchases = pgTable('purchases', {
  itemId: text('item_id').primaryKey(),
  customerId: text('customer_id').notNull()
})

// #region transaction
export const purchaseItem = async (
  bus: BusInstance,
  itemId: string,
  customerId: string
): Promise<void> =>
  bus.transaction(async ctx => {
    await transactionDb(ctx).insert(purchases).values({ itemId, customerId })
    await ctx.publish(new ItemPurchased(itemId, customerId))
  })
// #endregion transaction
