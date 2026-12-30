import {
  Bus,
  BusInstance,
  causedBy,
  deadLetter,
  defineWorkflow,
  HandlerContext,
  handlerFor,
  InMemoryQueue,
  Logger
} from '@node-ts/bus-core'
import { MessageAttributes, messageAttributes } from '@node-ts/bus-messages'
import { PostgresPersistence, postgresTransaction } from '@node-ts/bus-postgres'
import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { It, Mock, Times } from 'typemoq'
import { messageTypes } from '../snippets/message-types.generated.js'
import {
  ItemPurchased,
  ItemShipped,
  ShipItem
} from '../snippets/messages/index.js'
import { purchaseItem } from '../snippets/orms/drizzle-transaction.js'
import * as drizzle from '../snippets/orms/drizzle.js'
import * as knex from '../snippets/orms/knex.js'
import * as kysely from '../snippets/orms/kysely.js'
import * as mikroOrm from '../snippets/orms/mikro-orm.js'
import * as prisma7 from '../snippets/orms/prisma-7.js'
import * as prisma8 from '../snippets/orms/prisma-8.js'
import * as typeOrm from '../snippets/orms/typeorm.js'
import { FulfilmentWorkflowState } from '../snippets/workflows/fulfilment-workflow-state.js'
import { DATABASE_NAME, POSTGRES_URL } from './database-url.js'

jest.setTimeout(20_000)

// Set in database-url.ts, before the snippets read it
const connection = { connectionString: process.env.DATABASE_URL }
const schemaName = 'workflows'

type Context = Pick<HandlerContext, 'transaction'>

enum OwnTransaction {
  Savepoint = 'savepoint',
  EndsTheBusTransaction = 'ends-the-bus-transaction',
  ThrowsTypeError = 'throws-type-error'
}

interface Library {
  name: string
  shipItemHandler: typeof drizzle.shipItemHandler
  /**
   * Saves a shipment in the library's own transaction, then throws if it's told to
   */
  ownTransaction: (ctx: Context, itemId: string, fail: boolean) => Promise<void>
  /**
   * What that transaction does
   */
  ownTransactionIs: OwnTransaction
  start?: () => Promise<unknown>
  stop?: () => Promise<unknown>
}

class InnerTransactionFailed extends Error {}

const failIf = (fail: boolean): void => {
  if (fail) {
    throw new InnerTransactionFailed()
  }
}

const customerId = 'customer-1'

const libraries: Library[] = [
  {
    name: 'Drizzle',
    shipItemHandler: drizzle.shipItemHandler,
    ownTransaction: async (ctx, itemId, fail) =>
      drizzle.transactionDb(ctx).transaction(async tx => {
        await tx.insert(drizzle.shipments).values({ itemId, customerId })
        failIf(fail)
      }),
    ownTransactionIs: OwnTransaction.EndsTheBusTransaction
  },
  {
    name: 'Kysely',
    shipItemHandler: kysely.shipItemHandler,
    ownTransaction: async (ctx, itemId, fail) =>
      kysely
        .transactionDb(ctx)
        .transaction()
        .execute(async tx => {
          await tx
            .insertInto('shipments')
            .values({ item_id: itemId, customer_id: customerId })
            .execute()
          failIf(fail)
        }),
    ownTransactionIs: OwnTransaction.EndsTheBusTransaction
  },
  {
    name: 'Knex',
    shipItemHandler: knex.shipItemHandler,
    ownTransaction: async (ctx, itemId, fail) =>
      knex.db.transaction(
        async tx => {
          await tx('shipments').insert({
            item_id: itemId,
            customer_id: customerId
          })
          failIf(fail)
        },
        { connection: postgresTransaction(ctx) }
      ),
    ownTransactionIs: OwnTransaction.ThrowsTypeError,
    stop: async () => knex.db.destroy()
  },
  {
    name: 'TypeORM',
    shipItemHandler: typeOrm.shipItemHandler,
    ownTransaction: async (ctx, itemId, fail) =>
      typeOrm.transactionManager(ctx).transaction(async manager => {
        await manager.save(typeOrm.shipmentEntity, { itemId, customerId })
        failIf(fail)
      }),
    ownTransactionIs: OwnTransaction.Savepoint,
    start: async () => typeOrm.dataSource.initialize(),
    stop: async () => typeOrm.dataSource.destroy()
  },
  {
    name: 'MikroORM',
    shipItemHandler: mikroOrm.shipItemHandler,
    ownTransaction: async (ctx, itemId, fail) => {
      const em = await mikroOrm.transactionEntityManager(ctx)
      await em.transactional(async inner => {
        inner.create(mikroOrm.shipmentEntity, { itemId, customerId })
        await inner.flush()
        failIf(fail)
      })
    },
    ownTransactionIs: OwnTransaction.ThrowsTypeError,
    stop: async () => mikroOrm.orm.close()
  },
  {
    name: 'Prisma 7',
    shipItemHandler: prisma7.shipItemHandler,
    ownTransaction: async (ctx, itemId, fail) =>
      prisma7.transactionPrisma(ctx).$transaction(async tx => {
        await tx.shipment.create({ data: { itemId, customerId } })
        failIf(fail)
      }),
    ownTransactionIs: OwnTransaction.Savepoint
  },
  {
    name: 'Prisma 8',
    shipItemHandler: prisma8.shipItemHandler,
    ownTransaction: async (ctx, itemId, fail) =>
      prisma8.transactionPrisma(ctx).transaction(async tx => {
        await tx.orm.public.Shipment.create({ itemId, customerId })
        failIf(fail)
      }),
    ownTransactionIs: OwnTransaction.Savepoint
  }
]

/**
 * Runs statements on the server's own database, since the tests' one can't be dropped from inside it
 */
const onServer = async (...statements: string[]): Promise<void> => {
  const client = new Client({ connectionString: POSTGRES_URL })
  await client.connect()
  try {
    for (const statement of statements) {
      await client.query(statement)
    }
  } finally {
    await client.end()
  }
}

let pool: Pool

const shipmentExists = async (itemId: string): Promise<boolean> => {
  const { rowCount } = await pool.query(
    'select 1 from shipments where item_id = $1',
    [itemId]
  )
  return rowCount === 1
}

beforeAll(async () => {
  // A database of its own, so the tables are in `public`, where the libraries look for them
  await onServer(
    `drop database if exists ${DATABASE_NAME} with (force)`,
    `create database ${DATABASE_NAME}`
  )
  pool = new Pool(connection)
  await pool.query(`
    create table shipments (item_id text primary key, customer_id text not null, shipped_on date);
    create table purchases (item_id text primary key, customer_id text not null);
  `)
})

afterAll(async () => {
  await pool.end()
  await onServer(`drop database if exists ${DATABASE_NAME} with (force)`)
})

describe.each(libraries)('$name', library => {
  const failing = new Set<string>()
  const shipped = new Set<string>()
  const logger = Mock.ofType<Logger>()
  let queue: InMemoryQueue
  let bus: BusInstance

  const attributes: MessageAttributes = messageAttributes()

  /**
   * Handles a message in bus.transaction(), then throws if its item is in `failing`
   */
  const shipInTransaction = async (itemId: string): Promise<void> =>
    bus.transaction(async ctx => {
      await library.shipItemHandler.messageHandler(
        new ShipItem(itemId, customerId),
        attributes,
        ctx as HandlerContext
      )
      if (failing.has(itemId)) {
        throw new Error('Failed after shipping')
      }
    })

  beforeAll(async () => {
    await library.start?.()
    queue = new InMemoryQueue()
    const shippingWorkflow = defineWorkflow(FulfilmentWorkflowState).startedBy(
      ItemPurchased,
      async ({ itemId }, _state, ctx) => {
        await library.shipItemHandler.messageHandler(
          new ShipItem(itemId, customerId),
          attributes,
          ctx as unknown as HandlerContext
        )
        return { itemId, customerId, status: 'shipping-item' as const }
      }
    )
    bus = Bus.configure()
      .withMessageTypes(messageTypes)
      .withLogger(() => logger.object)
      .withTransport(queue)
      // Too few connections for one that isn't given back, or is given back twice, to go unnoticed
      .withPersistence(
        new PostgresPersistence({
          connection: { ...connection, max: 2 },
          schemaName
        })
      )
      .withOutbox()
      .withAutoProvision()
      .withRecoverability(() => deadLetter())
      .withHandler(
        library.shipItemHandler,
        handlerFor(ItemShipped, async ({ itemId }) => {
          shipped.add(itemId)
        })
      )
      .withWorkflow(shippingWorkflow)
      .withMiddleware({
        // Fails a message after its handler has written to the database and sent its event
        handler: async ({ message }, next) => {
          await next()
          if (failing.has((message as ShipItem).itemId)) {
            throw new Error('Failed after shipping')
          }
        }
      })
      .build()
    await bus.initialize()
    await bus.start()
  })

  afterAll(async () => {
    await bus.dispose()
    await library.stop?.()
  })

  describe.each([
    {
      where: 'a handler',
      ship: async (itemId: string) => bus.send(new ShipItem(itemId, customerId))
    },
    {
      where: 'a workflow handler',
      ship: async (itemId: string) =>
        bus.publish(new ItemPurchased(itemId, customerId))
    },
    {
      where: 'bus.transaction()',
      ship: async (itemId: string) => shipInTransaction(itemId)
    }
  ])('when $where writes with it', ({ ship }) => {
    describe('and succeeds', () => {
      const itemId = randomUUID()

      beforeAll(async () => {
        await ship(itemId)
        await queue.idle()
      })

      it('should keep what it wrote', async () => {
        expect(await shipmentExists(itemId)).toEqual(true)
      })

      it('should send its message', () => {
        expect(shipped.has(itemId)).toEqual(true)
      })
    })

    describe('and then fails', () => {
      const itemId = randomUUID()

      beforeAll(async () => {
        failing.add(itemId)
        await ship(itemId).catch(() => undefined)
        await queue.idle()
      })

      it('should roll back what it wrote', async () => {
        expect(await shipmentExists(itemId)).toEqual(false)
      })

      it('should not send its message', () => {
        expect(shipped.has(itemId)).toEqual(false)
      })
    })
  })

  describe('when writes run at the same time', () => {
    const itemIds = Array.from({ length: 10 }, () => randomUUID())

    beforeAll(async () => {
      await bus.transaction(async ctx => {
        await Promise.all(
          itemIds.map(async itemId =>
            library.shipItemHandler.messageHandler(
              new ShipItem(itemId, customerId),
              attributes,
              ctx as HandlerContext
            )
          )
        )
      })
    })

    it('should keep them all', async () => {
      const kept = await Promise.all(itemIds.map(shipmentExists))
      expect(kept).toEqual(itemIds.map(() => true))
    })
  })

  if (library.ownTransactionIs === OwnTransaction.Savepoint) {
    describe('when it runs a transaction of its own', () => {
      const keptId = randomUUID()
      const rolledBackId = randomUUID()
      const innerFailedId = randomUUID()
      const afterInnerFailedId = randomUUID()

      beforeAll(async () => {
        await bus.transaction(async ctx =>
          library.ownTransaction(ctx, keptId, false)
        )
        await bus
          .transaction(async ctx => {
            await library.ownTransaction(ctx, rolledBackId, false)
            throw new Error('Failed after its transaction')
          })
          .catch(() => undefined)
        await bus.transaction(async ctx => {
          await library
            .ownTransaction(ctx, innerFailedId, true)
            .catch((error: unknown) => {
              if (!(error instanceof InnerTransactionFailed)) {
                throw error
              }
            })
          await library.ownTransaction(ctx, afterInnerFailedId, false)
        })
      })

      it('should keep what it wrote', async () => {
        expect(await shipmentExists(keptId)).toEqual(true)
      })

      it("should roll it back with the bus' transaction", async () => {
        expect(await shipmentExists(rolledBackId)).toEqual(false)
      })

      it('should only undo its own work if it fails', async () => {
        expect(await shipmentExists(innerFailedId)).toEqual(false)
        expect(await shipmentExists(afterInnerFailedId)).toEqual(true)
      })
    })
  } else if (
    library.ownTransactionIs === OwnTransaction.EndsTheBusTransaction
  ) {
    describe('when it runs a transaction of its own', () => {
      const itemId = randomUUID()

      beforeAll(async () => {
        await bus
          .transaction(async ctx => {
            await library.ownTransaction(ctx, itemId, false)
            throw new Error('Failed after its transaction')
          })
          .catch(() => undefined)
      })

      it('should keep what it wrote, although the work failed', async () => {
        expect(await shipmentExists(itemId)).toEqual(true)
      })

      it('should log an error', () => {
        logger.verify(
          l =>
            l.error(
              It.is<string>(message => message.includes('was ended before')),
              It.isAny()
            ),
          Times.once()
        )
      })
    })
  } else {
    describe('when it runs a transaction of its own', () => {
      const itemId = randomUUID()
      let error: unknown

      beforeAll(async () => {
        error = await bus
          .transaction(async ctx => library.ownTransaction(ctx, itemId, false))
          .catch((e: unknown) => e)
      })

      it('should reject it', () => {
        expect(causedBy(error, [TypeError])).toEqual(true)
      })

      it('should keep nothing', async () => {
        expect(await shipmentExists(itemId)).toEqual(false)
      })
    })
  }
})

describe('transactionPrisma', () => {
  let bus: BusInstance

  beforeAll(async () => {
    bus = Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withPersistence(new PostgresPersistence({ connection, schemaName }))
      .withOutbox()
      .withAutoProvision()
      .build()
    await bus.initialize()
  })

  afterAll(async () => bus.dispose())

  describe('when a Prisma 7 $transaction() fails inside another', () => {
    const outerId = randomUUID()
    const innerId = randomUUID()

    beforeAll(async () => {
      await bus.transaction(async ctx =>
        prisma7.transactionPrisma(ctx).$transaction(async outer => {
          await outer.shipment.create({ data: { itemId: outerId, customerId } })
          await outer
            .$transaction(async inner => {
              await inner.shipment.create({
                data: { itemId: innerId, customerId }
              })
              failIf(true)
            })
            .catch((error: unknown) => {
              if (!(error instanceof InnerTransactionFailed)) {
                throw error
              }
            })
        })
      )
    })

    it('should only undo the inner one', async () => {
      expect(await shipmentExists(outerId)).toEqual(true)
      expect(await shipmentExists(innerId)).toEqual(false)
    })
  })

  describe('when a Prisma 8 transaction() asks for an isolation level', () => {
    const itemId = randomUUID()
    let error: unknown

    beforeAll(async () => {
      error = await bus
        .transaction(async ctx => {
          await prisma8
            .transactionPrisma(ctx)
            .orm.public.Shipment.create({ itemId, customerId })
          await prisma8
            .transactionPrisma(ctx)
            .transaction(async () => undefined, {
              isolationLevel: 'Serializable'
            })
        })
        .catch((e: unknown) => e)
    })

    it('should reject it, and keep nothing', async () => {
      expect(error).toBeInstanceOf(Error)
      expect(await shipmentExists(itemId)).toEqual(false)
    })
  })
})

describe('transactionEntityManager', () => {
  describe('when it reads a date', () => {
    const itemId = randomUUID()
    let bus: BusInstance
    let shippedOn: string | null | undefined
    let isUnchanged: boolean | undefined

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withPersistence(new PostgresPersistence({ connection, schemaName }))
        .withOutbox()
        .withAutoProvision()
        .build()
      await bus.initialize()
      await pool.query(
        `insert into shipments (item_id, customer_id, shipped_on) values ($1, $2, '2026-12-30')`,
        [itemId, customerId]
      )
      const rowVersion = async (): Promise<string> => {
        const { rows } = await pool.query<{ xmin: string }>(
          'select xmin from shipments where item_id = $1',
          [itemId]
        )
        return rows[0].xmin
      }
      const before = await rowVersion()
      await bus.transaction(async ctx => {
        const em = await mikroOrm.transactionEntityManager(ctx)
        const shipment = await em.findOneOrFail(mikroOrm.shipmentEntity, {
          itemId
        })
        shippedOn = shipment.shippedOn
        await em.flush()
      })
      isUnchanged = before === (await rowVersion())
    })

    afterAll(async () => {
      await bus.dispose()
      await mikroOrm.orm.close()
    })

    it('should read it as MikroORM does on its own connections', () => {
      expect(shippedOn).toEqual('2026-12-30')
    })

    it('should not write it back', () => {
      expect(isUnchanged).toEqual(true)
    })
  })
})

describe('purchaseItem', () => {
  const itemId = randomUUID()
  const purchased: string[] = []
  let bus: BusInstance

  beforeAll(async () => {
    const queue = new InMemoryQueue()
    bus = Bus.configure()
      .withMessageTypes(messageTypes)
      .withLogger(() => Mock.ofType<Logger>().object)
      .withTransport(queue)
      .withPersistence(new PostgresPersistence({ connection, schemaName }))
      .withOutbox()
      .withAutoProvision()
      .withHandler(
        handlerFor(ItemPurchased, async event => {
          purchased.push(event.itemId)
        })
      )
      .build()
    await bus.initialize()
    await bus.start()
    await purchaseItem(bus, itemId, customerId)
    await queue.idle()
  })

  afterAll(async () => bus.dispose())

  it('should keep the purchase', async () => {
    const { rowCount } = await pool.query(
      'select 1 from purchases where item_id = $1',
      [itemId]
    )
    expect(rowCount).toEqual(1)
  })

  it('should publish its event', () => {
    expect(purchased).toEqual([itemId])
  })
})
