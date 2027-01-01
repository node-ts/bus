import {
  Bus,
  BusInstance,
  defaultRecoverability,
  handlerFor,
  InMemoryQueue,
  Logger
} from '@node-ts/bus-core'
import { Event } from '@node-ts/bus-messages'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { inTransaction } from '../snippets/ddd/in-transaction.js'
import * as events from '../snippets/ddd/introduction/events.js'
import * as onTheBus from '../snippets/ddd/introduction/on-the-bus.js'
import { Order } from '../snippets/ddd/introduction/order.js'
import * as repository from '../snippets/ddd/introduction/repository.js'
import * as rules from '../snippets/ddd/introduction/rules.js'
import * as start from '../snippets/ddd/introduction/start.js'
import * as messages from '../snippets/ddd/messages.js'
import { orders } from '../snippets/ddd/order-repository.js'
import { Order as GuideOrder, OrderState } from '../snippets/ddd/order.js'
import { createDatabase, dropDatabase } from './database.js'
import { CREATE_ORDERS } from './orders-table.js'

jest.setTimeout(20_000)

const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
const reason = 'Too slow'

let pool: Pool
let published: { name: string; body: object }[]
let isDown: boolean

const broker: start.Broker = {
  publish: async (name, body) => {
    if (isDown) {
      throw new Error('The broker is down')
    }
    published.push({ name, body })
  }
}

const place = async (status: OrderState['status']): Promise<string> => {
  const orderId = randomUUID()
  await pool.query(
    'insert into orders (id, lines, status, version) values ($1, $2, $3, 1)',
    [orderId, JSON.stringify(lines), status]
  )
  return orderId
}

const statusOf = async (orderId: string): Promise<string | undefined> => {
  const { rows } = await pool.query<{ status: string }>(
    'select status from orders where id = $1',
    [orderId]
  )
  return rows[0]?.status
}

/** Resolves once a query waits for the row that a transaction has changed, so it has read the order from before */
const queryToWait = async (): Promise<void> => {
  for (;;) {
    const { rows } = await pool.query(
      `select 1 from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`
    )
    if (rows.length > 0) {
      return
    }
  }
}

/** Pays for an order in a transaction that's only committed once `work` has read the order, and waits to save it */
const payDuring = async <T>(
  orderId: string,
  work: () => Promise<T>
): Promise<T> => {
  const { result } = await inTransaction(pool, async client => {
    await orders.change(client, orderId, order => order.pay())
    const result = work()
    await queryToWait()
    // In an object, so that the payment is committed without waiting for it
    return { result }
  })
  return result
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

beforeEach(() => {
  published = []
  isDown = false
})

// Problem 2 is gone from the second step on, and 3 from the third. Only the bus solves 4.
describe.each([
  { name: 'start', sut: start, tellsOfRefusal: false, losesRace: true },
  { name: 'rules', sut: rules, tellsOfRefusal: false, losesRace: true },
  { name: 'events', sut: events, tellsOfRefusal: true, losesRace: true },
  {
    name: 'repository',
    sut: repository,
    tellsOfRefusal: true,
    losesRace: false
  }
])('the functions of $name.ts', ({ sut, tellsOfRefusal, losesRace }) => {
  const refusal = (orderId: string) => ({
    name: 'CancellationRefused',
    body: { orderId }
  })

  describe('when an order is cancelled twice', () => {
    it('should cancel it, and say so once', async () => {
      const orderId = await place('awaiting-payment')
      await sut.cancelOrder({ pool, broker, orderId, reason })
      await sut.cancelOrder({ pool, broker, orderId, reason })
      expect(await statusOf(orderId)).toEqual('cancelled')
      expect(published).toEqual([
        { name: 'OrderCancelled', body: { orderId, reason } }
      ])
    })
  })

  describe('when an order is paid for twice', () => {
    it('should be paid, and say so once', async () => {
      const orderId = await place('awaiting-payment')
      await sut.receivePayment({ pool, broker, orderId })
      await sut.receivePayment({ pool, broker, orderId })
      expect(await statusOf(orderId)).toEqual('paid')
      expect(published).toEqual([{ name: 'OrderPaid', body: { orderId } }])
    })
  })

  describe('when the payment comes after the cancellation', () => {
    it('should give the money back', async () => {
      const orderId = await place('cancelled')
      await sut.receivePayment({ pool, broker, orderId })
      expect(await statusOf(orderId)).toEqual('refund-due')
      expect(published).toEqual([
        { name: 'RefundDue', body: { orderId, amount: 9_000 } }
      ])
    })
  })

  describe('when a paid order is to be cancelled', () => {
    it(`should keep it paid, and ${tellsOfRefusal ? 'say so' : 'tell nobody'}`, async () => {
      const orderId = await place('paid')
      await sut.cancelOrder({ pool, broker, orderId, reason })
      expect(await statusOf(orderId)).toEqual('paid')
      expect(published).toEqual(tellsOfRefusal ? [refusal(orderId)] : [])
    })
  })

  describe('when the payment arrives while the order is being cancelled', () => {
    it(`should ${losesRace ? 'cancel an order that was paid for' : 'refuse to cancel it'}`, async () => {
      const orderId = await place('awaiting-payment')
      await payDuring(orderId, async () =>
        sut.cancelOrder({ pool, broker, orderId, reason })
      )
      expect(await statusOf(orderId)).toEqual(losesRace ? 'cancelled' : 'paid')
      expect(published).toEqual([
        losesRace
          ? { name: 'OrderCancelled', body: { orderId, reason } }
          : refusal(orderId)
      ])
    })
  })

  describe('when the broker is down', () => {
    it('should cancel the order, and never say so', async () => {
      const orderId = await place('awaiting-payment')
      isDown = true
      await expect(
        sut.cancelOrder({ pool, broker, orderId, reason })
      ).rejects.toThrow('The broker is down')
      isDown = false
      await sut.cancelOrder({ pool, broker, orderId, reason })
      expect(await statusOf(orderId)).toEqual('cancelled')
      expect(published).toEqual([])
    })
  })
})

describe('the handlers of on-the-bus.ts', () => {
  let queue: InMemoryQueue
  let sut: BusInstance
  let received: Event[]
  let onReceived: () => void

  /** A queue that refuses one message after the broker went down */
  class UnreliableQueue extends InMemoryQueue {
    override async publish(
      ...args: Parameters<InMemoryQueue['publish']>
    ): Promise<void> {
      if (isDown) {
        isDown = false
        throw new Error('The broker is down')
      }
      return super.publish(...args)
    }
  }

  const record = async (event: Event): Promise<void> => {
    received.push(event)
    onReceived()
  }

  beforeAll(async () => {
    queue = new UnreliableQueue()
    sut = Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withTransport(queue)
      .withPersistence(
        new PostgresPersistence({
          connection: { connectionString: process.env.DATABASE_URL },
          schemaName: 'workflows'
        })
      )
      .withOutbox()
      .withAutoProvision()
      .withRecoverability(defaultRecoverability({ maxAttempts: 3, delay: 0 }))
      .withHandler(
        onTheBus.cancelOrder,
        onTheBus.receivePayment,
        handlerFor(messages.OrderPaid, record),
        handlerFor(messages.OrderCancelled, record),
        handlerFor(messages.CancellationRefused, record),
        handlerFor(messages.RefundDue, record)
      )
      .build()
    await sut.initialize()
    await sut.start()
  })

  afterAll(async () => sut.dispose())

  let firstReceived: Promise<void>

  beforeEach(() => {
    received = []
    firstReceived = new Promise(resolve => {
      onReceived = resolve
    })
  })

  describe('when an order is cancelled, and then paid for', () => {
    it('should give the money back', async () => {
      const orderId = await place('awaiting-payment')
      await sut.send(messages.CancelOrder({ orderId, reason }))
      await queue.idle()
      await sut.publish(messages.PaymentReceived({ orderId }))
      await queue.idle()
      expect(await statusOf(orderId)).toEqual('refund-due')
      expect(received).toEqual([
        messages.OrderCancelled({ orderId }),
        messages.RefundDue({ orderId, amount: 9_000 })
      ])
    })
  })

  describe('when the payment arrives while the order is being cancelled', () => {
    it('should refuse to cancel it, and say so', async () => {
      const orderId = await place('awaiting-payment')
      await payDuring(orderId, async () =>
        sut.send(messages.CancelOrder({ orderId, reason }))
      )
      await queue.idle()
      expect(await statusOf(orderId)).toEqual('paid')
      expect(received).toEqual([messages.CancellationRefused({ orderId })])
    })
  })

  describe('when the broker is down', () => {
    it('should cancel the order, and say so later', async () => {
      const orderId = await place('awaiting-payment')
      isDown = true
      await sut.send(messages.CancelOrder({ orderId, reason }))
      await firstReceived
      expect(isDown).toEqual(false)
      expect(await statusOf(orderId)).toEqual('cancelled')
      expect(received).toEqual([messages.OrderCancelled({ orderId })])
    })
  })
})

describe('the Order of the introduction', () => {
  const statuses: OrderState['status'][] = [
    'awaiting-payment',
    'paid',
    'cancelled',
    'refund-due'
  ]

  it.each(statuses)('should do as that of the guide when it is %s', status => {
    const changes = [
      (order: Order | GuideOrder) => order.cancel({ reason }),
      (order: Order | GuideOrder) => order.pay()
    ]
    for (const change of changes) {
      const sut = new Order({ id: 'order-1', lines, status })
      const expected = new GuideOrder({ id: 'order-1', lines, status })
      change(sut)
      change(expected)
      expect(sut.state).toEqual(expected.state)
      expect(sut.events).toEqual(expected.events)
    }
  })
})
