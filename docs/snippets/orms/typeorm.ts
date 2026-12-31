import { HandlerContext, handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { DataSource, EntityManager, EntitySchema } from 'typeorm'
import { ItemShipped, ShipItem } from '../messages/index.js'

interface Shipment {
  itemId: string
  customerId: string
}

export const shipmentEntity = new EntitySchema<Shipment>({
  name: 'Shipment',
  tableName: 'shipments',
  columns: {
    itemId: { type: 'text', name: 'item_id', primary: true },
    customerId: { type: 'text', name: 'customer_id' }
  }
})

export const dataSource = new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_URL,
  entities: [shipmentEntity]
})

export const transactionManager = (
  ctx: Pick<HandlerContext, 'transaction'>
): EntityManager => {
  const client = postgresTransaction(ctx)
  const queryRunner = dataSource.createQueryRunner()
  return Object.assign(queryRunner, {
    connect: async () => client,
    // Tell TypeORM that it's in a transaction. Otherwise even save() begins and commits one of its own.
    isTransactionActive: true,
    transactionDepth: 1
  }).manager
}

export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    await transactionManager(ctx).save(shipmentEntity, { itemId, customerId })
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
