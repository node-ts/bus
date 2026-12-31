import { Bus, BusInstance, Logger, Persistence } from '@node-ts/bus-core'
import { MongodbPersistence, mongoSession } from '@node-ts/bus-mongodb'
import { PostgresPersistence, postgresTransaction } from '@node-ts/bus-postgres'
import {
  AggregateChangedConcurrently,
  AggregateStore,
  BusContext,
  contextStore,
  StoreCheck,
  storeChecks
} from '@node-ts/ddd'
import { PrismaPg } from '@prisma/adapter-pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { MongoClient } from 'mongodb'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { inTransaction } from '../snippets/ddd/in-transaction.js'
import { mongodbOrderStore } from '../snippets/ddd/mongodb-order-store.js'
import { orderRepository } from '../snippets/ddd/order-publishing.js'
import { orderStore as pgStore } from '../snippets/ddd/order-store.js'
import { Order, OrderState } from '../snippets/ddd/order.js'
import { orderStore as drizzleStore } from '../snippets/orms/ddd/drizzle.js'
import { orderStore as prismaStore } from '../snippets/orms/ddd/prisma-7.js'
import {
  orderEntity,
  orderStore as typeOrmStore
} from '../snippets/orms/ddd/typeorm.js'
import { transactionDb } from '../snippets/orms/drizzle.js'
import { transactionPrisma } from '../snippets/orms/prisma-7.js'
import { PrismaClient } from '../snippets/orms/prisma-7/generated/client.js'
import { dataSource, transactionManager } from '../snippets/orms/typeorm.js'
import { createDatabase, dropDatabase } from './database.js'
import { CREATE_ORDERS } from './orders-table.js'

jest.setTimeout(20_000)

const MONGODB_DATABASE = 'docs_ddd'
const mongoClient = new MongoClient(
  process.env.MONGODB_URL ||
    'mongodb://localhost:27017/workflows?directConnection=true'
)

const createPostgresPersistence = (): Persistence =>
  new PostgresPersistence({
    connection: { connectionString: process.env.DATABASE_URL },
    schemaName: 'workflows'
  })

const createMongodbPersistence = (): Persistence =>
  new MongodbPersistence(
    { connection: '', databaseName: MONGODB_DATABASE },
    mongoClient
  )

const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL })
})
const mongodbStore = mongodbOrderStore(
  mongoClient.db(MONGODB_DATABASE).collection('orders')
)

/**
 * The checks, for a store on whatever a driver runs its transactions on
 */
const checksOf = <TTransaction>(
  store: AggregateStore<OrderState, TTransaction>,
  transaction: (work: (tx: TTransaction) => Promise<void>) => Promise<unknown>
): StoreCheck[] =>
  storeChecks<OrderState, TTransaction>({
    store,
    transaction: async work => {
      await transaction(work)
    },
    create: () => ({
      id: randomUUID(),
      lines,
      status: 'awaiting-payment',
      note: 'Ring twice'
    }),
    change: ({ id }) => ({ id, lines: [...lines, ...lines], status: 'paid' })
  })

beforeAll(async () => {
  await createDatabase()
  await pool.query(CREATE_ORDERS)
  await mongoClient.db(MONGODB_DATABASE).dropDatabase()
  dataSource.setOptions({ entities: [orderEntity] })
  await dataSource.initialize()
})

afterAll(async () => {
  await dataSource.destroy()
  await prisma.$disconnect()
  await pool.end()
  await dropDatabase()
  // The bus closed it
  await mongoClient.connect()
  await mongoClient.db(MONGODB_DATABASE).dropDatabase()
  await mongoClient.close()
})

describe.each([
  {
    name: 'pg',
    checks: checksOf(pgStore, async work => inTransaction(pool, work))
  },
  {
    name: 'Drizzle',
    checks: checksOf(drizzleStore, async work =>
      drizzle(pool).transaction(work)
    )
  },
  {
    name: 'Prisma',
    checks: checksOf(prismaStore, async work => prisma.$transaction(work))
  },
  {
    name: 'TypeORM',
    checks: checksOf(typeOrmStore, async work => dataSource.transaction(work))
  },
  {
    name: 'MongoDB',
    checks: checksOf(mongodbStore, async work =>
      mongoClient.withSession(async session => session.withTransaction(work))
    )
  }
])('the store on $name, in a transaction of its own', ({ checks }) => {
  it.each(checks)('$name', async ({ run }) => {
    await expect(run()).resolves.toBeUndefined()
  })
})

const onBus: {
  name: string
  store: AggregateStore<OrderState, BusContext>
  createPersistence: () => Persistence
}[] = [
  {
    name: 'pg',
    store: contextStore(pgStore, postgresTransaction),
    createPersistence: createPostgresPersistence
  },
  {
    name: 'Drizzle',
    store: contextStore(drizzleStore, transactionDb),
    createPersistence: createPostgresPersistence
  },
  {
    name: 'Prisma',
    store: contextStore(prismaStore, transactionPrisma),
    createPersistence: createPostgresPersistence
  },
  {
    name: 'TypeORM',
    store: contextStore(typeOrmStore, transactionManager),
    createPersistence: createPostgresPersistence
  },
  {
    name: 'MongoDB',
    store: contextStore(mongodbStore, mongoSession),
    createPersistence: createMongodbPersistence
  }
]

describe.each(onBus)(
  "the store on $name, in the bus' transaction",
  ({ store, createPersistence }) => {
    let bus: BusInstance

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withPersistence(createPersistence())
        .withOutbox()
        .withAutoProvision()
        .asSendOnly()
        .build()
      await bus.initialize()
    })

    afterAll(async () => bus.dispose())

    it.each(checksOf(store, async work => bus.transaction(work)))(
      '$name',
      async ({ run }) => {
        await expect(run()).resolves.toBeUndefined()
      }
    )

    it('should say that someone else saved an order in the meantime', async () => {
      const orders = orderRepository(store)
      const orderId = randomUUID()
      await bus.transaction(async ctx =>
        orders.add(ctx, Order.place({ id: orderId, lines }))
      )
      let numLoaded = 0
      let bothLoaded = (): void => undefined
      const areLoaded = new Promise<void>(resolve => {
        bothLoaded = resolve
      })
      const waiting = orderRepository({
        ...store,
        load: async (ctx, id) => {
          const loaded = await store.load(ctx, id)
          numLoaded++
          if (numLoaded === 2) {
            bothLoaded()
          }
          await areLoaded
          return loaded
        }
      })
      const change = async (): Promise<unknown> =>
        bus.transaction(async ctx =>
          waiting.change(ctx, orderId, order => order.pay())
        )

      const results = await Promise.allSettled([change(), change()])

      const failures = results.flatMap(result =>
        result.status === 'rejected' ? [result.reason as unknown] : []
      )
      expect(failures).toHaveLength(1)
      expect(failures[0]).toBeInstanceOf(AggregateChangedConcurrently)
    })
  }
)
