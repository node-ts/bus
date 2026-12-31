import { Bus, BusInstance, Logger, Persistence } from '@node-ts/bus-core'
import { MongodbPersistence } from '@node-ts/bus-mongodb'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { AggregateChangedConcurrently, storeChecks } from '@node-ts/ddd'
import { MongoClient } from 'mongodb'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { mongodbOrderStore } from '../snippets/ddd/mongodb-order-store.js'
import { orderRepository } from '../snippets/ddd/order-repository.js'
import { orderStore as pgStore } from '../snippets/ddd/order-store.js'
import { Order, OrderState } from '../snippets/ddd/order.js'
import { orderStore as drizzleStore } from '../snippets/orms/ddd/drizzle.js'
import { orderStore as prismaStore } from '../snippets/orms/ddd/prisma-7.js'
import {
  orderEntity,
  orderStore as typeOrmStore
} from '../snippets/orms/ddd/typeorm.js'
import { dataSource } from '../snippets/orms/typeorm.js'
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

beforeAll(async () => {
  await createDatabase()
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  await pool.query(CREATE_ORDERS)
  await pool.end()
  await mongoClient.db(MONGODB_DATABASE).dropDatabase()
  dataSource.setOptions({ entities: [orderEntity] })
  await dataSource.initialize()
})

afterAll(async () => {
  await dataSource.destroy()
  await dropDatabase()
  // The bus closed it
  await mongoClient.connect()
  await mongoClient.db(MONGODB_DATABASE).dropDatabase()
  await mongoClient.close()
})

describe.each([
  { name: 'pg', store: pgStore, createPersistence: createPostgresPersistence },
  {
    name: 'Drizzle',
    store: drizzleStore,
    createPersistence: createPostgresPersistence
  },
  {
    name: 'Prisma',
    store: prismaStore,
    createPersistence: createPostgresPersistence
  },
  {
    name: 'TypeORM',
    store: typeOrmStore,
    createPersistence: createPostgresPersistence
  },
  {
    name: 'MongoDB',
    store: mongodbOrderStore(
      mongoClient.db(MONGODB_DATABASE).collection('orders')
    ),
    createPersistence: createMongodbPersistence
  }
])('the store on $name', ({ store, createPersistence }) => {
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

  it.each(
    storeChecks<OrderState>({
      store,
      transaction: async work => bus.transaction(work),
      create: () => ({
        id: randomUUID(),
        lines,
        status: 'awaiting-payment',
        note: 'Ring twice'
      }),
      change: ({ id }) => ({ id, lines: [...lines, ...lines], status: 'paid' })
    })
  )('$name', async ({ run }) => {
    await expect(run()).resolves.toBeUndefined()
  })
  it('should say that someone else saved an order in the meantime', async () => {
    const orders = orderRepository(store)
    const orderId = randomUUID()
    await bus.transaction(async ctx =>
      orders.add(ctx, Order.place(orderId, lines))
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
    const change = async (): Promise<OrderState> =>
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
})
