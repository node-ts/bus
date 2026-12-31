import { HandlerContext, handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { Kysely, PostgresDialect } from 'kysely'
import { ItemShipped, ShipItem } from '../messages/index.js'

export interface Database {
  shipments: { item_id: string; customer_id: string }
}

export const transactionDb = (ctx: Pick<HandlerContext, 'transaction'>) => {
  const { query } = postgresTransaction(ctx)
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: {
        // Every query runs on the bus' connection, which the bus releases
        connect: async () => ({ query, release: () => undefined }),
        end: async () => undefined,
        options: {}
      }
    })
  })
}

export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    await transactionDb(ctx)
      .insertInto('shipments')
      .values({ item_id: itemId, customer_id: customerId })
      .execute()
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
