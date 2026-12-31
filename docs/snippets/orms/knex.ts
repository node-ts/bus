import { handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import knex from 'knex'
import { ItemShipped, ShipItem } from '../messages/index.js'

export const db = knex({ client: 'pg' })

export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    await db('shipments')
      .insert({ item_id: itemId, customer_id: customerId })
      // Without this, the query runs on Knex's own pool, outside the transaction
      .connection(postgresTransaction(ctx))
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
