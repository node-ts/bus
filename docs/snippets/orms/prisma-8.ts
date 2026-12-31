import { HandlerContext, handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import postgres from '@prisma/orm-postgres/runtime'
import { Client, QueryConfig } from 'pg'
import { ItemShipped, ShipItem } from '../messages/index.js'
import { contract } from './prisma-8/contract.js'

// Prisma sends these for transaction() and for nested writes. Use a savepoint of the bus' transaction instead.
const savepoints: Record<string, string> = {
  BEGIN: 'savepoint prisma',
  COMMIT: 'release savepoint prisma',
  ROLLBACK: 'rollback to savepoint prisma'
}

export const transactionPrisma = (ctx: Pick<HandlerContext, 'transaction'>) => {
  const { query } = postgresTransaction(ctx)
  // A client that never connects, since its queries run on the bus' connection
  const client = Object.assign(new Client(), {
    connect: async () => undefined,
    query: async (statement: string | QueryConfig, values?: unknown[]) => {
      if (typeof statement !== 'string') {
        return query(statement)
      }
      const savepoint = savepoints[statement]
      if (
        !savepoint &&
        /^(begin|start|commit|end|rollback)\b/i.test(statement)
      ) {
        throw new Error(`Prisma would end the bus' transaction: ${statement}`)
      }
      return query(savepoint ?? statement, values)
    }
  })
  return postgres({
    contract,
    pg: client as Client,
    // Otherwise each message's client starts with a query that checks the database has this contract
    verifyContractSignature: false
  })
}

export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    // Make one for each message, and use it for all of the handler's queries
    const prisma = transactionPrisma(ctx)
    await prisma.orm.public.Shipment.create({ itemId, customerId })
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)
