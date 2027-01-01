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
import { AggregateNotFound } from '@node-ts/ddd'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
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

const isQueryWaiting = async (): Promise<boolean> => {
  const { rows } = await pool.query(
    `select 1 from pg_stat_activity
     where datname = current_database() and wait_event_type = 'Lock'`
  )
  return rows.length > 0
}

/**
 * Pays for an order in a transaction that's only committed once `work` has read the order from before, and either waits
 * to save it or is done without. The event of this payment isn't published.
 */
const payDuring = async (
  orderId: string,
  work: () => Promise<void>
): Promise<void> => {
  const { working } = await inTransaction(pool, async client => {
    await orders.change(client, orderId, order => order.pay())
    let isDone = false
    const working = work().finally(() => {
      isDone = true
    })
    const deadline = Date.now() + 5_000
    while (!isDone && !(await isQueryWaiting())) {
      if (Date.now() > deadline) {
        throw new Error('Nothing waited for the payment to be committed')
      }
      await wait(10)
    }
    // In an object, so that the payment is committed without waiting for it
    return { working }
  })
  await working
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
  {
    name: 'start',
    sut: start,
    tellsOfRefusal: false,
    losesRace: true,
    unknownOrderError: TypeError
  },
  {
    name: 'rules',
    sut: rules,
    tellsOfRefusal: false,
    losesRace: true,
    unknownOrderError: TypeError
  },
  {
    name: 'events',
    sut: events,
    tellsOfRefusal: true,
    losesRace: true,
    unknownOrderError: TypeError
  },
  {
    name: 'repository',
    sut: repository,
    tellsOfRefusal: true,
    losesRace: false,
    unknownOrderError: AggregateNotFound
  }
])(
  'the functions of $name.ts',
  ({ sut, tellsOfRefusal, losesRace, unknownOrderError }) => {
    let orderId: string

    const cancel = async () =>
      sut.cancelOrder({ pool, broker, orderId, reason })
    const pay = async () => sut.receivePayment({ pool, broker, orderId })

    const cancelled = () => ({
      name: 'OrderCancelled',
      body: { orderId, reason }
    })
    const refused = () => ({ name: 'CancellationRefused', body: { orderId } })
    const paid = () => ({ name: 'OrderPaid', body: { orderId } })
    const refundDue = () => ({
      name: 'RefundDue',
      body: { orderId, amount: 9_000 }
    })

    describe('when an order is cancelled twice', () => {
      beforeEach(async () => {
        orderId = await place('awaiting-payment')
        await cancel()
        await cancel()
      })

      it('should be cancelled', async () => {
        expect(await statusOf(orderId)).toEqual('cancelled')
      })

      it('should say so once', () => {
        expect(published).toEqual([cancelled()])
      })

      describe('and then paid for twice', () => {
        beforeEach(async () => {
          await pay()
          await pay()
        })

        it('should have a refund due', async () => {
          expect(await statusOf(orderId)).toEqual('refund-due')
        })

        it('should give the money back once', () => {
          expect(published).toEqual([cancelled(), refundDue()])
        })
      })
    })

    describe('when an order is paid for twice', () => {
      beforeEach(async () => {
        orderId = await place('awaiting-payment')
        await pay()
        await pay()
      })

      it('should be paid', async () => {
        expect(await statusOf(orderId)).toEqual('paid')
      })

      it('should say so once', () => {
        expect(published).toEqual([paid()])
      })

      describe('and then cancelled twice', () => {
        beforeEach(async () => {
          await cancel()
          await cancel()
        })

        it('should stay paid', async () => {
          expect(await statusOf(orderId)).toEqual('paid')
        })

        it(`should ${tellsOfRefusal ? 'say so each time' : 'tell nobody'}`, () => {
          expect(published).toEqual(
            tellsOfRefusal ? [paid(), refused(), refused()] : [paid()]
          )
        })
      })
    })

    describe('when the payment arrives while the order is being cancelled', () => {
      beforeEach(async () => {
        orderId = await place('awaiting-payment')
        await payDuring(orderId, cancel)
      })

      it(`should ${losesRace ? 'be cancelled, although it was paid for' : 'stay paid'}`, async () => {
        expect(await statusOf(orderId)).toEqual(
          losesRace ? 'cancelled' : 'paid'
        )
      })

      it(`should ${losesRace ? 'say that it was cancelled' : 'refuse to cancel it'}`, () => {
        expect(published).toEqual([losesRace ? cancelled() : refused()])
      })
    })

    describe('when the payment arrives while the order is being cancelled again', () => {
      beforeEach(async () => {
        orderId = await place('cancelled')
        await payDuring(orderId, cancel)
      })

      it('should have a refund due', async () => {
        expect(await statusOf(orderId)).toEqual('refund-due')
      })

      describe('and the payment is repeated', () => {
        beforeEach(pay)

        it('should not give the money back a second time', () => {
          expect(published).toEqual([])
        })
      })
    })

    describe('when the broker is down', () => {
      let cancelling: Promise<void>

      beforeEach(async () => {
        orderId = await place('awaiting-payment')
        isDown = true
        cancelling = cancel()
        await cancelling.catch(() => undefined)
        isDown = false
      })

      it('should fail', async () => {
        await expect(cancelling).rejects.toThrow('The broker is down')
      })

      it('should cancel the order', async () => {
        expect(await statusOf(orderId)).toEqual('cancelled')
      })

      describe('and the order is cancelled again', () => {
        beforeEach(cancel)

        it('should never say so', () => {
          expect(published).toEqual([])
        })
      })
    })

    describe('when the order does not exist', () => {
      beforeEach(() => {
        orderId = randomUUID()
      })

      it(`should fail with ${unknownOrderError.name}`, async () => {
        await expect(cancel()).rejects.toThrow(unknownOrderError)
      })
    })
  }
)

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
  let orderId: string

  beforeEach(() => {
    received = []
    firstReceived = new Promise(resolve => {
      onReceived = resolve
    })
  })

  const cancel = async () => {
    await sut.send(messages.CancelOrder({ orderId, reason }))
    await queue.idle()
  }
  const pay = async () => {
    await sut.publish(messages.PaymentReceived({ orderId }))
    await queue.idle()
  }

  describe('when an order is cancelled twice, and then paid for twice', () => {
    beforeEach(async () => {
      orderId = await place('awaiting-payment')
      await cancel()
      await cancel()
      await pay()
      await pay()
    })

    it('should have a refund due', async () => {
      expect(await statusOf(orderId)).toEqual('refund-due')
    })

    it('should say that it was cancelled, and give the money back, once', () => {
      expect(received).toEqual([
        messages.OrderCancelled({ orderId }),
        messages.RefundDue({ orderId, amount: 9_000 })
      ])
    })
  })

  describe('when an order is paid for twice', () => {
    beforeEach(async () => {
      orderId = await place('awaiting-payment')
      await pay()
      await pay()
    })

    it('should be paid', async () => {
      expect(await statusOf(orderId)).toEqual('paid')
    })

    it('should say so once', () => {
      expect(received).toEqual([messages.OrderPaid({ orderId })])
    })
  })

  describe('when the payment arrives while the order is being cancelled', () => {
    beforeEach(async () => {
      orderId = await place('awaiting-payment')
      await payDuring(orderId, cancel)
    })

    it('should stay paid', async () => {
      expect(await statusOf(orderId)).toEqual('paid')
    })

    it('should refuse to cancel it', () => {
      expect(received).toEqual([messages.CancellationRefused({ orderId })])
    })
  })

  describe('when the payment arrives while the order is being cancelled again', () => {
    beforeEach(async () => {
      orderId = await place('cancelled')
      await payDuring(orderId, cancel)
    })

    it('should have a refund due', async () => {
      expect(await statusOf(orderId)).toEqual('refund-due')
    })

    describe('and the payment is repeated', () => {
      beforeEach(pay)

      it('should not give the money back a second time', () => {
        expect(received).toEqual([])
      })
    })
  })

  describe('when the broker is down', () => {
    beforeEach(async () => {
      orderId = await place('awaiting-payment')
      isDown = true
      await sut.send(messages.CancelOrder({ orderId, reason }))
      await firstReceived
    })

    it('should have failed to send the event once', () => {
      expect(isDown).toEqual(false)
    })

    it('should cancel the order', async () => {
      expect(await statusOf(orderId)).toEqual('cancelled')
    })

    it('should say so later', () => {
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
