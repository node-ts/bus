import { HandlerContext, handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { PrismaPg } from '@prisma/adapter-pg'
import { Pool } from 'pg'
import { ItemShipped, ShipItem } from '../messages/index.js'
import { Prisma, PrismaClient } from './prisma-7/generated/client.js'

export const transactionPrisma = (
  ctx: Pick<HandlerContext, 'transaction'>
): Prisma.TransactionClient => {
  const { query } = postgresTransaction(ctx)
  // A pool that never connects, since its queries run on the bus' connection
  const factory = new PrismaPg(Object.assign(new Pool(), { query }))
  const { provider, adapterName } = factory

  const connect = async () => {
    const adapter = await factory.connect()
    // Prisma begins a transaction for $transaction() and for nested writes. Use a savepoint of the bus' instead.
    const startTransaction = async () => {
      await query('savepoint prisma')
      return {
        provider,
        adapterName,
        // Have Prisma call commit() and rollback(), rather than send them as queries too
        options: { usePhantomQuery: true },
        queryRaw: adapter.queryRaw.bind(adapter),
        executeRaw: adapter.executeRaw.bind(adapter),
        commit: async () => {
          await query('release savepoint prisma')
        },
        rollback: async () => {
          await query('rollback to savepoint prisma')
        },
        // For a $transaction() inside another
        createSavepoint: async (name: string) => {
          await query(`savepoint ${name}`)
        },
        releaseSavepoint: async (name: string) => {
          await query(`release savepoint ${name}`)
        },
        rollbackToSavepoint: async (name: string) => {
          await query(`rollback to savepoint ${name}`)
        }
      }
    }
    return Object.assign(adapter, { startTransaction })
  }
  return new PrismaClient({ adapter: { provider, adapterName, connect } })
}

export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    // Make one for each message, and use it for all of the handler's queries
    const prisma = transactionPrisma(ctx)
    await prisma.shipment.create({ data: { itemId, customerId } })
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
