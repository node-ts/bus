import { Test } from '@nestjs/testing'
import {
  Bus,
  BusConfiguration,
  BusInstance,
  defaultRecoverability,
  handlerFor,
  InMemoryQueue,
  Logger
} from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { BusModule } from '@node-ts/bus-nestjs'
import { PostgresPersistence, postgresTransaction } from '@node-ts/bus-postgres'
import { busStore, defineRepository } from '@node-ts/ddd'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Pool, PoolClient } from 'pg'
import 'reflect-metadata'
import { Mock } from 'typemoq'
import { inTransaction } from '../snippets/ddd/in-transaction.js'
import * as messages from '../snippets/ddd/messages.js'
import { configureBus, placeOrder } from '../snippets/ddd/order-bus.js'
import {
  placeAndCancel as placeAndCancelWithFunctions,
  testFunctions
} from '../snippets/ddd/order-functions-usage.js'
import { cancelOrderHandler } from '../snippets/ddd/order-handlers.js'
import { OrdersModule as BusOrdersModule } from '../snippets/ddd/order-nestjs-bus.js'
import { OrderService, OrdersModule } from '../snippets/ddd/order-nestjs.js'
import { orderRepository } from '../snippets/ddd/order-publishing.js'
import {
  cancelOrder,
  cancelOrderWithAudit,
  orders as ownOrders
} from '../snippets/ddd/order-repository.js'
import { postCancellation, putOrder } from '../snippets/ddd/order-routes.js'
import { orderStore } from '../snippets/ddd/order-store.js'
import {
  testAggregate,
  testHandler,
  testProcess,
  testSaving
} from '../snippets/ddd/order-testing.js'
import {
  CancellationRefused,
  Order,
  OrderCancelled
} from '../snippets/ddd/order.js'
import { cancelOrder as plainCancelOrder } from '../snippets/ddd/plain-function.js'
import { tryAgain } from '../snippets/ddd/try-again.js'
import {
  EmailAddress,
  EmailAddressInvalid
} from '../snippets/ddd/value-objects.js'
import { createDatabase, dropDatabase } from './database.js'
import { CREATE_ORDERS } from './orders-table.js'

jest.setTimeout(20_000)

const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
const storeOnBus = busStore(orderStore, postgresTransaction)
const orders = orderRepository(storeOnBus)

let pool: Pool
let queue: InMemoryQueue
let received: Message[]

const record = async (message: Message): Promise<void> => {
  received.push(message)
}

/**
 * The names of the messages about an order that arrived, other than those that the test sent
 */
const receivedAbout = (orderId: string): string[] =>
  received
    .filter(message => (message as { orderId?: string }).orderId === orderId)
    .map(({ $name }) => $name)
    .sort()

const statusOf = async (orderId: string): Promise<string | undefined> => {
  const { rows } = await pool.query<{ status: string }>(
    'select status from orders where id = $1',
    [orderId]
  )
  return rows[0]?.status
}

const createPersistence = (): PostgresPersistence =>
  new PostgresPersistence({
    connection: { connectionString: process.env.DATABASE_URL },
    schemaName: 'workflows'
  })

/**
 * Runs a configuration on an in-memory queue, and records what's published and sent
 */
const forTest = (configuration: BusConfiguration): BusConfiguration => {
  queue = new InMemoryQueue()
  received = []
  return configuration
    .withLogger(() => Mock.ofType<Logger>().object)
    .withTransport(queue)
    .withAutoProvision()
    .withRecoverability(defaultRecoverability({ maxAttempts: 3, delay: 0 }))
    .withHandler(
      handlerFor(messages.OrderPlaced, record),
      handlerFor(messages.OrderPaid, record),
      handlerFor(messages.OrderCancelled, record),
      handlerFor(messages.CancellationRefused, record),
      handlerFor(messages.RefundDue, record),
      handlerFor(messages.RequestPayment, record),
      handlerFor(messages.ShipOrder, record)
    )
}

const startBus = async (
  configuration: BusConfiguration
): Promise<BusInstance> => {
  const bus = forTest(configuration).build()
  await bus.initialize()
  await bus.start()
  return bus
}

beforeAll(async () => {
  await createDatabase()
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
  await pool.query(CREATE_ORDERS)
})

afterAll(async () => {
  await pool.end()
  await dropDatabase()
})

describe('the tests that the guide shows', () => {
  it.each<{ name: string; run: () => void | Promise<void> }>([
    { name: 'an aggregate', run: testAggregate },
    { name: 'code that saves', run: testSaving },
    { name: 'a handler', run: testHandler },
    { name: 'a workflow', run: testProcess },
    { name: 'plain functions', run: testFunctions }
  ])('should pass for $name', async ({ run }) => {
    await expect(Promise.resolve(run())).resolves.toBeUndefined()
  })
})

describe('EmailAddress', () => {
  it('should only take what has an @', () => {
    expect(new EmailAddress('Anna@example.com').value).toEqual(
      'anna@example.com'
    )
    expect(() => new EmailAddress('anna')).toThrow(EmailAddressInvalid)
  })
})

describe('Order on a bus', () => {
  let sut: BusInstance

  beforeAll(async () => {
    sut = await startBus(configureBus(createPersistence()))
  })

  afterAll(async () => sut.dispose())

  const place = async (orderId: string): Promise<void> => {
    await placeOrder(sut, orders, { id: orderId, lines })
    await queue.idle()
  }

  describe('when an order is placed', () => {
    const orderId = randomUUID()

    beforeAll(async () => place(orderId))

    it('should publish it, and have the workflow ask for the payment', () => {
      expect(receivedAbout(orderId)).toEqual([
        messages.RequestPayment.NAME,
        messages.OrderPlaced.NAME
      ])
      expect(received).toContainEqual(
        messages.OrderPlaced({ orderId, total: 9_000 })
      )
    })
  })

  describe('when two messages say that an order is paid for', () => {
    const orderId = randomUUID()

    beforeAll(async () => {
      await place(orderId)
      await queue.idle()
      await sut.publish(messages.PaymentReceived({ orderId }))
      await queue.idle()
      await sut.publish(messages.PaymentReceived({ orderId }))
      await queue.idle()
    })

    it('should have it shipped once', async () => {
      expect(await statusOf(orderId)).toEqual('paid')
      expect(receivedAbout(orderId)).toEqual([
        messages.RequestPayment.NAME,
        messages.OrderPaid.NAME,
        messages.OrderPlaced.NAME,
        messages.ShipOrder.NAME
      ])
    })
  })

  describe('when an order is paid for after it was cancelled', () => {
    const orderId = randomUUID()

    beforeAll(async () => {
      await place(orderId)
      await sut.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
      await queue.idle()
      await sut.publish(messages.PaymentReceived({ orderId }))
      await queue.idle()
    })

    it('should give the money back', async () => {
      expect(await statusOf(orderId)).toEqual('refund-due')
      expect(received).toContainEqual(
        messages.RefundDue({ orderId, amount: 9_000 })
      )
    })
  })

  describe('when a paid order is to be cancelled', () => {
    const orderId = randomUUID()

    beforeAll(async () => {
      await place(orderId)
      await sut.publish(messages.PaymentReceived({ orderId }))
      await queue.idle()
      await sut.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
      await queue.idle()
    })

    it('should keep it paid, and say so', async () => {
      expect(await statusOf(orderId)).toEqual('paid')
      expect(receivedAbout(orderId)).toContain(
        messages.CancellationRefused.NAME
      )
      expect(receivedAbout(orderId)).not.toContain(messages.OrderCancelled.NAME)
    })

    it('should not dead-letter the message', () => {
      expect(queue.deadLetterQueue).toHaveLength(0)
    })
  })
})

describe('Order without a bus', () => {
  const place = async (): Promise<string> => {
    const orderId = randomUUID()
    await putOrder({ pool, orderId, lines })
    return orderId
  }

  describe('when a route places an order twice', () => {
    it('should save it once', async () => {
      const orderId = randomUUID()
      const first = await putOrder({ pool, orderId, lines })
      const second = await putOrder({ pool, orderId, lines })
      expect([first.status, second.status]).toEqual([201, 409])
      expect(await statusOf(orderId)).toEqual('awaiting-payment')
    })
  })

  describe('when a route places an order that makes no sense', () => {
    it.each([
      { name: 'no lines', wrongLines: [] },
      {
        name: 'a negative quantity',
        wrongLines: [{ ...lines[0], quantity: -2 }]
      }
    ])('should refuse $name, and save nothing', async ({ wrongLines }) => {
      const orderId = randomUUID()
      const { status } = await putOrder({ pool, orderId, lines: wrongLines })
      expect(status).toEqual(422)
      expect(await statusOf(orderId)).toBeUndefined()
    })
  })

  describe('when an order is cancelled', () => {
    it('should return its state and events', async () => {
      const { state, events } = await cancelOrder({
        pool,
        orderId: await place(),
        reason: 'Too slow'
      })
      expect(state.status).toEqual('cancelled')
      expect(events).toEqual([new OrderCancelled({ reason: 'Too slow' })])
    })

    it('should save its events with it', async () => {
      const orderId = await place()
      await pool.query(
        'create table order_events (order_id text not null, event jsonb not null)'
      )
      await cancelOrderWithAudit({ pool, orderId, reason: 'Too slow' })
      const { rows } = await pool.query('select * from order_events')
      expect(rows).toEqual([
        {
          order_id: orderId,
          event: { type: 'OrderCancelled', reason: 'Too slow' }
        }
      ])
    })
  })

  describe('when a route cancels an order', () => {
    const cancel = async (orderId: string): Promise<number> =>
      (await postCancellation({ pool, orderId, reason: 'Too slow' })).status

    it('should do so, and do nothing the second time', async () => {
      const orderId = await place()
      expect([await cancel(orderId), await cancel(orderId)]).toEqual([204, 204])
      expect(await statusOf(orderId)).toEqual('cancelled')
    })

    it('should say so if it is paid for, or not there', async () => {
      const orderId = await place()
      await inTransaction(pool, async client =>
        ownOrders.change(client, orderId, order => order.pay())
      )
      expect([await cancel(orderId), await cancel('none')]).toEqual([409, 404])
      expect(await statusOf(orderId)).toEqual('paid')
    })

    it('should cancel it if that is asked several times at once', async () => {
      const orderId = await place()
      const statuses = await Promise.all([
        cancel(orderId),
        cancel(orderId),
        cancel(orderId)
      ])
      expect(statuses).toEqual([204, 204, 204])
    })
  })

  describe('when someone else pays for it in the meantime', () => {
    it('should be tried again, and refuse', async () => {
      const orderId = await place()
      let numTries = 0
      const overtaken = defineRepository({
        name: 'Order',
        aggregate: Order,
        store: {
          ...orderStore,
          load: async (client: PoolClient, id: string) => {
            const loaded = await orderStore.load(client, id)
            if (++numTries === 1) {
              await inTransaction(pool, async other =>
                ownOrders.change(other, id, order => order.pay())
              )
            }
            return loaded
          }
        }
      })
      const { state, events } = await tryAgain(async () =>
        inTransaction(pool, async client =>
          overtaken.change(client, orderId, order =>
            order.cancel({ reason: 'Too slow' })
          )
        )
      )
      expect(numTries).toEqual(2)
      expect(state.status).toEqual('paid')
      expect(events).toEqual([new CancellationRefused()])
    })
  })

  describe('when plain functions place and cancel an order', () => {
    it('should save it', async () => {
      const orderId = randomUUID()
      await placeAndCancelWithFunctions({
        pool,
        orderId,
        lines,
        reason: 'Too slow'
      })
      expect(await statusOf(orderId)).toEqual('cancelled')
    })
  })
})

describe('the workflow of an order', () => {
  let sut: BusInstance

  beforeAll(async () => {
    sut = await startBus(configureBus(createPersistence()))
  })

  afterAll(async () => sut.dispose())

  const processesOf = async (orderId: string): Promise<string[]> => {
    const { rows } = await pool.query<{ status: string }>(
      `select data->>'$status' as status from workflows."salesorder-process" where data->>'orderId' = $1`,
      [orderId]
    )
    return rows.map(({ status }) => status)
  }

  describe('when two messages say that an order was placed', () => {
    const orderId = randomUUID()

    beforeAll(async () => {
      const placed = messages.OrderPlaced({ orderId, total: 9_000 })
      await Promise.all([sut.publish(placed), sut.publish(placed)])
      await queue.idle()
      await sut.publish(placed)
      await queue.idle()
    })

    it('should ask for one payment', () => {
      expect(
        receivedAbout(orderId).filter(
          name => name === messages.RequestPayment.NAME
        )
      ).toHaveLength(1)
    })

    it('should have one process', async () => {
      expect(await processesOf(orderId)).toEqual(['running'])
    })
  })

  describe('when the cancellation of an order arrives before the order', () => {
    const orderId = randomUUID()

    beforeAll(async () => {
      await sut.publish(messages.OrderCancelled({ orderId }))
      await queue.idle()
      await sut.publish(messages.OrderPlaced({ orderId, total: 9_000 }))
      await queue.idle()
    })

    it('should not ask for a payment', () => {
      expect(receivedAbout(orderId)).toEqual(
        [messages.OrderCancelled.NAME, messages.OrderPlaced.NAME].sort()
      )
    })

    it('should not leave a process open', async () => {
      expect(await processesOf(orderId)).toEqual(['complete'])
    })
  })
})

describe('inTransaction', () => {
  const pay = async (client: PoolClient, orderId: string): Promise<unknown> =>
    ownOrders.change(client, orderId, order => order.pay())

  const terminate = async (client: PoolClient): Promise<void> => {
    const { rows } = await client.query<{ pid: number }>(
      'select pg_backend_pid() as pid'
    )
    const ended = new Promise(resolve => client.once('end', resolve))
    await pool.query('select pg_terminate_backend($1)', [rows[0].pid])
    await ended
  }

  let orderId: string

  beforeEach(async () => {
    orderId = randomUUID()
    await putOrder({ pool, orderId, lines })
  })

  describe('when the error of a query is caught', () => {
    it('should reject, since Postgres keeps nothing', async () => {
      const work = inTransaction(pool, async client => {
        await pay(client, orderId)
        await client.query('select nope').catch(() => undefined)
      })
      await expect(work).rejects.toThrow('one of its queries failed')
      expect(await statusOf(orderId)).toEqual('awaiting-payment')
    })
  })

  describe('when the connection is lost', () => {
    it('should reject, and leave the pool working', async () => {
      const work = inTransaction(pool, async client => {
        await pay(client, orderId)
        await terminate(client)
      })
      await expect(work).rejects.toThrow()
      expect(await statusOf(orderId)).toEqual('awaiting-payment')
      await inTransaction(pool, async client => pay(client, orderId))
      expect(await statusOf(orderId)).toEqual('paid')
    })

    it('should reject with the first error, and not that of the rollback', async () => {
      const failure = new Error('Fails after the connection')
      const work = inTransaction(pool, async client => {
        await terminate(client)
        throw failure
      })
      await expect(work).rejects.toBe(failure)
    })
  })

  describe('when the rollback fails on a connection that still works', () => {
    it('should close it, so that nobody else gets its transaction', async () => {
      const impatient = new Pool({
        connectionString: process.env.DATABASE_URL,
        query_timeout: 200
      })
      const work = inTransaction(impatient, async client => {
        await pay(client, orderId)
        await client.query('select pg_sleep(1)')
      })
      await expect(work).rejects.toThrow('timeout')
      expect(impatient.totalCount).toEqual(0)
      await impatient.end()
      expect(await statusOf(orderId)).toEqual('awaiting-payment')
    })
  })
})

// Node.js runs it as it is, without compiling it, as the README and the guide say
describe('the quick start', () => {
  it('should print that the order is cancelled', async () => {
    await pool.query('create schema quick_start')
    const output = execFileSync(
      process.execPath,
      [join(__dirname, '../snippets/ddd/quick-start.ts')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          DATABASE_URL: `${process.env.DATABASE_URL}?options=-csearch_path%3Dquick_start`
        }
      }
    )
    expect(output).toContain('The order is cancelled')
    expect(output).toContain("reason: 'Too expensive'")
  })
})

describe('when a container makes the handler', () => {
  const orderId = randomUUID()

  const placeAndCancel = async (bus: BusInstance): Promise<void> => {
    await bus.transaction(async ctx =>
      orders.add(ctx, Order.place({ id: orderId, lines }))
    )
    await bus.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
    await queue.idle()
  }

  beforeEach(async () => {
    await pool.query('delete from orders')
  })

  it('should give a service the repository without the bus too', async () => {
    const app = await Test.createTestingModule({
      imports: [OrdersModule]
    }).compile()
    await putOrder({ pool, orderId, lines })
    const { events } = await app
      .get(OrderService)
      .cancel({ orderId, reason: 'Too slow' })
    await app.get(Pool).end()
    expect(events).toEqual([new OrderCancelled({ reason: 'Too slow' })])
    expect(await statusOf(orderId)).toEqual('cancelled')
  })

  it('should be given the repository by NestJS', async () => {
    const app = await Test.createTestingModule({
      imports: [
        BusModule.forRoot({
          configure: bus =>
            forTest(bus).withPersistence(createPersistence()).withOutbox()
        }),
        BusOrdersModule
      ]
    }).compile()
    await app.init()
    await placeAndCancel(app.get(BusInstance))
    await app.close()
    expect(await statusOf(orderId)).toEqual('cancelled')
  })
})

// What the guide says goes wrong with the function that it starts with
describe('the plain function', () => {
  const orderId = randomUUID()
  let published: string[]
  let isDown: boolean

  const broker = {
    publish: async (name: string) => {
      if (isDown) {
        throw new Error('The broker is down')
      }
      published.push(name)
    }
  }

  const pay = async (): Promise<unknown> =>
    pool.query(
      `update orders set status = 'paid', version = version + 1 where id = $1 and status = 'awaiting-payment'`,
      [orderId]
    )

  beforeEach(async () => {
    published = []
    isDown = false
    await pool.query('delete from orders')
    await pool.query(
      `insert into orders (id, lines, status, version) values ($1, $2, 'awaiting-payment', 1)`,
      [orderId, JSON.stringify(lines)]
    )
  })

  describe('when nothing goes wrong', () => {
    it('should cancel the order, and say so', async () => {
      await plainCancelOrder({ pool, broker, orderId })
      expect(await statusOf(orderId)).toEqual('cancelled')
      expect(published).toEqual(['order-cancelled'])
    })
  })

  describe('when the payment arrives between its queries', () => {
    it('should cancel an order that was paid for', async () => {
      const slowPool = {
        query: async (text: string, values: unknown[]) => {
          const result = await pool.query(text, values)
          if (text.startsWith('select')) {
            await pay()
          }
          return result
        }
      } as unknown as Pool
      await plainCancelOrder({ pool: slowPool, broker, orderId })
      expect(await statusOf(orderId)).toEqual('cancelled')
    })

    it('should stay paid with a repository on the bus, which says that it was refused', async () => {
      const slowOrders = orderRepository({
        ...storeOnBus,
        load: async (ctx, id) => {
          const loaded = await storeOnBus.load(ctx, id)
          await pay()
          return loaded
        }
      })
      const bus = await startBus(
        Bus.configure()
          .withPersistence(createPersistence())
          .withOutbox()
          .withHandler(cancelOrderHandler(slowOrders))
      )
      await bus.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
      await queue.idle()
      expect(await statusOf(orderId)).toEqual('paid')
      expect(receivedAbout(orderId)).toEqual([
        messages.CancellationRefused.NAME
      ])
      await bus.dispose()
    })
  })

  describe('when the event cannot be sent the first time', () => {
    it('should cancel the order, and never say so', async () => {
      isDown = true
      await expect(plainCancelOrder({ pool, broker, orderId })).rejects.toThrow(
        'The broker is down'
      )
      isDown = false
      await plainCancelOrder({ pool, broker, orderId })
      expect(await statusOf(orderId)).toEqual('cancelled')
      expect(published).toEqual([])
    })
  })
})
