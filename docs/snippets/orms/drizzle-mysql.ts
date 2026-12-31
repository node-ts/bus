import { HandlerContext, handlerFor } from '@node-ts/bus-core'
import { mysqlTransaction } from '@node-ts/bus-mysql'
import { mysqlTable, varchar } from 'drizzle-orm/mysql-core'
import { drizzle } from 'drizzle-orm/mysql2'
import type { Connection } from 'mysql2/promise'
import { ItemShipped, ShipItem } from '../messages/index.js'

export const shipments = mysqlTable('shipments', {
  itemId: varchar('item_id', { length: 64 }).primaryKey(),
  customerId: varchar('customer_id', { length: 64 }).notNull()
})

// Drizzle's types ask for a whole connection, but it only uses query
export const transactionDb = (ctx: Pick<HandlerContext, 'transaction'>) =>
  drizzle(mysqlTransaction(ctx) as Connection)

export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    await transactionDb(ctx).insert(shipments).values({ itemId, customerId })
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
