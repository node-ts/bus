import { HandlerContext, handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { drizzle } from 'drizzle-orm/node-postgres'
import { pgTable, text } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { ItemShipped, ShipItem } from '../messages/index.js'

export const shipments = pgTable('shipments', {
  itemId: text('item_id').primaryKey(),
  customerId: text('customer_id').notNull()
})

// Drizzle's types ask for a whole client, but it only uses query
export const transactionDb = (ctx: Pick<HandlerContext, 'transaction'>) =>
  drizzle(postgresTransaction(ctx) as PoolClient)

export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    await transactionDb(ctx).insert(shipments).values({ itemId, customerId })
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
