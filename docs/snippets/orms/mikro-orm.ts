import {
  defineEntity,
  EntityManager,
  MikroORM,
  p,
  PostgreSqlConnection
} from '@mikro-orm/postgresql'
import { HandlerContext, handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { Kysely, PostgresDialect, PostgresPoolClient } from 'kysely'
import { ItemShipped, ShipItem } from '../messages/index.js'

export const shipmentEntity = defineEntity({
  name: 'Shipment',
  tableName: 'shipments',
  properties: {
    itemId: p.text().primary(),
    customerId: p.text(),
    shippedOn: p.date().nullable()
  }
})

export const orm = new MikroORM({
  clientUrl: process.env.DATABASE_URL,
  entities: [shipmentEntity]
})

export const transactionEntityManager = async (
  ctx: Pick<HandlerContext, 'transaction'>
): Promise<EntityManager> => {
  const { query } = postgresTransaction(ctx)
  // MikroORM reads dates and intervals with parsers of its own, which the bus' connection doesn't have
  const connection = orm.em.getConnection() as PostgreSqlConnection
  const { types } = (await connection.getNativeClient()).options
  const kysely = new Kysely({
    dialect: new PostgresDialect({
      pool: {
        connect: async () =>
          ({
            query: async (text: string, values?: unknown[]) =>
              query({ text, values, types }),
            release: () => undefined
          }) as unknown as PostgresPoolClient,
        end: async () => undefined,
        options: {}
      }
    })
  })
  const em = orm.em.fork()
  em.setTransactionContext(kysely)
  return em
}

export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    const em = await transactionEntityManager(ctx)
    em.create(shipmentEntity, { itemId, customerId })
    // The bus commits the transaction, but doesn't know about MikroORM's unit of work
    await em.flush()
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
