import { Test } from '@nestjs/testing'
import {
  Bus,
  BusConfiguration,
  BusInstance,
  defaultRecoverability,
  handlerContext,
  handlerFor,
  InMemoryQueue,
  Logger
} from '@node-ts/bus-core'
import { Message, messageAttributes } from '@node-ts/bus-messages'
import { BusModule } from '@node-ts/bus-nestjs'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { inMemoryStore } from '@node-ts/ddd'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import 'reflect-metadata'
import { Mock } from 'typemoq'
import * as messages from '../snippets/ddd/messages.js'
import { configureBus } from '../snippets/ddd/order-bus.js'
import {
  cancelOrderHandler,
  place,
  testFunctions
} from '../snippets/ddd/order-functions-usage.js'
import * as functions from '../snippets/ddd/order-functions.js'
import { cancelOrderHandler as repositoryCancelOrderHandler } from '../snippets/ddd/order-handlers.js'
import { OrdersModule } from '../snippets/ddd/order-nestjs.js'
import { orderRepository } from '../snippets/ddd/order-repository.js'
import { putOrder } from '../snippets/ddd/order-routes.js'
import { orderStore } from '../snippets/ddd/order-store.js'
import {
  testAggregate,
  testHandler,
  testProcess
} from '../snippets/ddd/order-testing.js'
import { Order } from '../snippets/ddd/order.js'
import { cancelOrderHandler as plainCancelOrderHandler } from '../snippets/ddd/plain-handler.js'
import {
  EmailAddress,
  EmailAddressInvalid
} from '../snippets/ddd/value-objects.js'
import { createDatabase, dropDatabase } from './database.js'
import { CREATE_ORDERS } from './orders-table.js'

jest.setTimeout(20_000)

const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
const orders = orderRepository(orderStore)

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

  describe('when a route places an order twice', () => {
    const orderId = randomUUID()
    let statuses: number[]

    beforeAll(async () => {
      const first = await putOrder(sut, orders, orderId, lines)
      const second = await putOrder(sut, orders, orderId, lines)
      statuses = [first.status, second.status]
      await queue.idle()
    })

    it('should save it once', async () => {
      expect(statuses).toEqual([201, 409])
      expect(await statusOf(orderId)).toEqual('awaiting-payment')
    })

    it('should publish it once, and have the workflow ask for the payment', () => {
      expect(receivedAbout(orderId)).toEqual([
        messages.RequestPayment.NAME,
        messages.OrderPlaced.NAME
      ])
      expect(received).toContainEqual(
        messages.OrderPlaced({ orderId, total: 9_000 })
      )
    })
  })

  describe('when a route places an order that makes no sense', () => {
    it.each([
      { name: 'no lines', wrongLines: [] },
      {
        name: 'a negative quantity',
        wrongLines: [{ ...lines[0], quantity: -2 }]
      }
    ])(
      'should refuse $name, and save and publish nothing',
      async ({ wrongLines }) => {
        const orderId = randomUUID()
        const { status } = await putOrder(sut, orders, orderId, wrongLines)
        await queue.idle()
        expect(status).toEqual(422)
        expect(await statusOf(orderId)).toBeUndefined()
        expect(receivedAbout(orderId)).toEqual([])
      }
    )
  })

  describe('when two messages say that an order is paid for', () => {
    const orderId = randomUUID()

    beforeAll(async () => {
      await putOrder(sut, orders, orderId, lines)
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
      await putOrder(sut, orders, orderId, lines)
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
      await putOrder(sut, orders, orderId, lines)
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

  describe('when plain functions place and cancel an order', () => {
    const orderId = randomUUID()
    const functionOrders = functions.orderRepository(orderStore)

    beforeAll(async () => {
      await place(sut, functionOrders, orderId, lines)
      await sut.transaction(async ctx =>
        functionOrders.change(ctx, orderId, order =>
          functions.cancelOrder(order, 'Too slow')
        )
      )
      await queue.idle()
    })

    it('should save and publish both', async () => {
      expect(await statusOf(orderId)).toEqual('cancelled')
      expect(receivedAbout(orderId)).toEqual(
        expect.arrayContaining([
          messages.OrderPlaced.NAME,
          messages.OrderCancelled.NAME
        ])
      )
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

describe('a handler that uses plain functions', () => {
  it('should publish that the order is cancelled', async () => {
    const { state } = functions.placeOrder('order-1', lines)
    const handler = cancelOrderHandler(
      functions.orderRepository(inMemoryStore(state))
    )
    const ctx = handlerContext({ transaction: {} })
    await handler.messageHandler(
      messages.CancelOrder({ orderId: 'order-1', reason: 'Too slow' }),
      messageAttributes(),
      ctx
    )
    expect(ctx.published.map(({ message }) => message)).toEqual([
      messages.OrderCancelled({ orderId: 'order-1' })
    ])
  })
})

describe('when a container makes the handler', () => {
  const orderId = randomUUID()

  const placeAndCancel = async (bus: BusInstance): Promise<void> => {
    await bus.transaction(async ctx =>
      orders.add(ctx, Order.place(orderId, lines))
    )
    await bus.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
    await queue.idle()
  }

  beforeEach(async () => {
    await pool.query('delete from orders')
  })

  it('should be given the repository by NestJS', async () => {
    const app = await Test.createTestingModule({
      imports: [
        BusModule.forRoot({
          configure: bus =>
            forTest(bus).withPersistence(createPersistence()).withOutbox()
        }),
        OrdersModule
      ]
    }).compile()
    await app.init()
    await placeAndCancel(app.get(BusInstance))
    await app.close()
    expect(await statusOf(orderId)).toEqual('cancelled')
  })
})

// What the guide says goes wrong with the handler that it starts with
describe('the plain handler', () => {
  const orderId = randomUUID()
  let bus: BusInstance

  const placeAwaitingPayment = async (): Promise<void> => {
    await pool.query('delete from orders')
    await pool.query(
      `insert into orders (id, lines, status, version) values ($1, $2, 'awaiting-payment', 1)`,
      [orderId, JSON.stringify(lines)]
    )
  }

  const pay = async (): Promise<unknown> =>
    pool.query(
      `update orders set status = 'paid', version = version + 1 where id = $1 and status = 'awaiting-payment'`,
      [orderId]
    )

  beforeEach(placeAwaitingPayment)

  afterEach(async () => bus.dispose())

  describe('when nothing goes wrong', () => {
    it('should cancel the order, and say so', async () => {
      bus = await startBus(
        Bus.configure().withHandler(plainCancelOrderHandler(pool))
      )
      await bus.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
      await queue.idle()
      expect(await statusOf(orderId)).toEqual('cancelled')
      expect(receivedAbout(orderId)).toEqual([messages.OrderCancelled.NAME])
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
      bus = await startBus(
        Bus.configure().withHandler(plainCancelOrderHandler(slowPool))
      )
      await bus.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
      await queue.idle()
      expect(await statusOf(orderId)).toEqual('cancelled')
    })

    it('should stay paid with a repository, which says that it was refused', async () => {
      const slowOrders = orderRepository({
        ...orderStore,
        load: async (ctx, id) => {
          const loaded = await orderStore.load(ctx, id)
          await pay()
          return loaded
        }
      })
      bus = await startBus(
        Bus.configure()
          .withPersistence(createPersistence())
          .withOutbox()
          .withHandler(repositoryCancelOrderHandler(slowOrders))
      )
      await bus.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
      await queue.idle()
      expect(await statusOf(orderId)).toEqual('paid')
      expect(receivedAbout(orderId)).toEqual([
        messages.CancellationRefused.NAME
      ])
    })
  })

  describe('when the event cannot be sent the first time', () => {
    it('should cancel the order, and never say so', async () => {
      bus = await startBus(
        Bus.configure().withHandler(plainCancelOrderHandler(pool))
      )
      const publish = queue.publish.bind(queue)
      let isDown = true
      queue.publish = async (...args) => {
        if (isDown) {
          isDown = false
          throw new Error('The broker is down')
        }
        return publish(...args)
      }
      await bus.send(messages.CancelOrder({ orderId, reason: 'Too slow' }))
      await queue.idle()
      expect(isDown).toEqual(false)
      expect(await statusOf(orderId)).toEqual('cancelled')
      expect(receivedAbout(orderId)).toEqual([])
      expect(queue.deadLetterQueue).toHaveLength(0)
    })
  })
})
