import {
  Bus,
  BusInstance,
  defaultRecoverability,
  handlerFor,
  InMemoryQueue,
  Logger
} from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import {
  AggregateAlreadyExists,
  AggregateChangedConcurrently,
  AggregateNotFound
} from './error'
import {
  CREATE_ORDERS,
  messages,
  Order,
  OrderAlreadyPaid,
  orderRepository,
  POSTGRES_URL,
  postgresOrderStore
} from './test'

jest.setTimeout(30_000)

const schemaName = 'ddd_repository_tests'
describe('defineRepository', () => {
  const published: Message[] = []
  /** The orders whose next message fails after its handlers have run */
  const failOnce = new Set<string>()
  /** The orders whose handler catches every error, as it shouldn't */
  const swallowErrors = new Set<string>()
  /** The orders that someone else saves as soon as they're next loaded */
  const overtaken = new Set<string>()
  const handled: string[] = []
  let pool: Pool
  let queue: InMemoryQueue
  let bus: BusInstance

  const sut = orderRepository({
    ...postgresOrderStore,
    load: async (ctx, id) => {
      const loaded = await postgresOrderStore.load(ctx, id)
      if (overtaken.delete(id)) {
        await pool.query(
          `update orders set note = 'Overtaken', version = version + 1 where id = $1`,
          [id]
        )
      }
      return loaded
    }
  })

  const publishedFor = (orderId: string): string[] =>
    published
      .filter(message => (message as { orderId?: string }).orderId === orderId)
      .map(({ $name }) => $name)

  const timesHandled = (orderId: string): number =>
    handled.filter(id => id === orderId).length

  const savedOrder = async (orderId: string): Promise<unknown> => {
    const { rows } = await pool.query<object>(
      'select status, note, version from orders where id = $1',
      [orderId]
    )
    return rows[0]
  }

  const givenOrder = async (): Promise<string> => {
    const orderId = randomUUID()
    await bus.transaction(async ctx => sut.add(ctx, Order.place(orderId)))
    await queue.idle()
    published.length = 0
    return orderId
  }

  beforeAll(async () => {
    const connection = {
      connectionString: POSTGRES_URL,
      options: `-c search_path=${schemaName}`,
      max: 20
    }
    pool = new Pool(connection)
    await pool.query(
      `drop schema if exists ${schemaName} cascade; create schema ${schemaName}; ${CREATE_ORDERS}`
    )
    queue = new InMemoryQueue()
    const record = async (event: Message): Promise<void> => {
      published.push(event)
    }
    bus = Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withTransport(queue)
      .withPersistence(new PostgresPersistence({ connection, schemaName }))
      .withOutbox()
      .withAutoProvision()
      .withConcurrency(8)
      .withRecoverability(defaultRecoverability({ maxAttempts: 30, delay: 0 }))
      .withHandler(
        handlerFor(messages.PayOrder, async ({ orderId }, _attributes, ctx) => {
          handled.push(orderId)
          const pay = sut.change(ctx, orderId, order => {
            order.pay()
          })
          await (swallowErrors.has(orderId) ? pay.catch(() => undefined) : pay)
        }),
        // Two handlers of one message, which share its transaction
        handlerFor(
          messages.ChangeNote,
          async ({ orderId, note }, _attributes, ctx) => {
            await sut.change(ctx, orderId, order => order.changeNote(note))
          }
        ),
        handlerFor(
          messages.ChangeNote,
          async ({ orderId }, _attributes, ctx) => {
            await sut.change(ctx, orderId, order => order.changeNote('Second'))
          }
        ),
        handlerFor(messages.OrderPlaced, record),
        handlerFor(messages.OrderPaid, record),
        handlerFor(messages.OrderCancelled, record)
      )
      .withMiddleware({
        handler: async ({ message }, next) => {
          const { orderId } = message as unknown as { orderId: string }
          await next()
          if (failOnce.delete(orderId)) {
            throw new Error('Fails after the handler')
          }
        }
      })
      .build()
    await bus.initialize()
    await bus.start()
  })

  afterAll(async () => {
    await bus.dispose()
    await pool.query(`drop schema if exists ${schemaName} cascade`)
    await pool.end()
  })

  describe('when a handler fails after the change', () => {
    let orderId: string

    beforeAll(async () => {
      orderId = await givenOrder()
      failOnce.add(orderId)
      await bus.send(messages.PayOrder({ orderId }))
      await queue.idle()
    })

    it('should keep nothing of it, and save it once on the retry', async () => {
      expect(timesHandled(orderId)).toEqual(2)
      expect(await savedOrder(orderId)).toEqual({
        status: 'paid',
        note: null,
        version: 2
      })
    })

    it('should publish the event once', () => {
      expect(publishedFor(orderId)).toEqual([messages.OrderPaid.NAME])
    })
  })

  describe('when the work of bus.transaction() fails after the change', () => {
    let orderId: string

    beforeAll(async () => {
      orderId = await givenOrder()
      const failure = new Error('Fails after the change')
      const work = bus.transaction(async ctx => {
        await sut.change(ctx, orderId, order => order.pay())
        throw failure
      })
      await expect(work).rejects.toBe(failure)
      await queue.idle()
    })

    it('should save and publish nothing', async () => {
      expect(await savedOrder(orderId)).toMatchObject({ version: 1 })
      expect(publishedFor(orderId)).toHaveLength(0)
    })
  })

  describe('when someone else saves the aggregate while a message changes it', () => {
    let orderId: string

    beforeAll(async () => {
      orderId = await givenOrder()
      overtaken.add(orderId)
      await bus.send(messages.PayOrder({ orderId }))
      await queue.idle()
    })

    it('should retry the message, and keep both changes', async () => {
      expect(timesHandled(orderId)).toEqual(2)
      expect(await savedOrder(orderId)).toEqual({
        status: 'paid',
        note: 'Overtaken',
        version: 3
      })
    })

    it('should publish the event once', () => {
      expect(publishedFor(orderId)).toEqual([messages.OrderPaid.NAME])
    })
  })

  describe('when that happens, and the handler catches the error', () => {
    let orderId: string

    beforeAll(async () => {
      orderId = await givenOrder()
      overtaken.add(orderId)
      swallowErrors.add(orderId)
      await bus.send(messages.PayOrder({ orderId }))
      await queue.idle()
    })

    it('should still retry the message, so the change is kept', async () => {
      expect(timesHandled(orderId)).toEqual(2)
      expect(await savedOrder(orderId)).toMatchObject({ status: 'paid' })
      expect(publishedFor(orderId)).toEqual([messages.OrderPaid.NAME])
    })
  })

  describe('when two handlers of a message change the same aggregate', () => {
    let orderId: string

    beforeAll(async () => {
      orderId = await givenOrder()
      await bus.send(messages.ChangeNote({ orderId, note: 'First' }))
      await queue.idle()
    })

    it('should save one change after the other', async () => {
      expect(await savedOrder(orderId)).toMatchObject({
        note: 'Second',
        version: 3
      })
    })
  })

  describe('when many messages change one aggregate at once', () => {
    let orderId: string

    beforeAll(async () => {
      orderId = await givenOrder()
      await Promise.all(
        Array.from({ length: 20 }, async (_, index) =>
          bus.send(messages.ChangeNote({ orderId, note: `Note ${index}` }))
        )
      )
      await queue.idle()
    })

    it('should keep the changes of each', async () => {
      expect(await savedOrder(orderId)).toMatchObject({ version: 41 })
    })
  })

  describe('when two transactions change an aggregate at once', () => {
    let orderId: string
    let failures: unknown[]

    beforeAll(async () => {
      orderId = await givenOrder()
      let numLoaded = 0
      let bothLoaded = (): void => undefined
      const areLoaded = new Promise<void>(resolve => {
        bothLoaded = resolve
      })
      const waiting = orderRepository({
        ...postgresOrderStore,
        update: async (...args) => {
          numLoaded++
          if (numLoaded === 2) {
            bothLoaded()
          }
          await areLoaded
          return postgresOrderStore.update(...args)
        }
      })
      const results = await Promise.allSettled([
        bus.transaction(async ctx =>
          waiting.change(ctx, orderId, order => order.pay())
        ),
        bus.transaction(async ctx =>
          waiting.change(ctx, orderId, order => order.cancel('Too slow'))
        )
      ])
      await queue.idle()
      failures = results.flatMap(result =>
        result.status === 'rejected' ? [result.reason as unknown] : []
      )
    })

    it('should refuse one of them', () => {
      expect(failures).toHaveLength(1)
      expect(failures[0]).toBeInstanceOf(AggregateChangedConcurrently)
    })

    it('should publish what the other did', async () => {
      const { status } = (await savedOrder(orderId)) as { status: string }
      expect(publishedFor(orderId)).toEqual([
        status === 'paid'
          ? messages.OrderPaid.NAME
          : messages.OrderCancelled.NAME
      ])
    })
  })

  describe('when a change is refused in bus.transaction()', () => {
    it.each([
      {
        name: 'a taken id',
        work: async (orderId: string) =>
          bus.transaction(async ctx => sut.add(ctx, Order.place(orderId))),
        error: AggregateAlreadyExists
      },
      {
        name: 'an unknown id',
        work: async () =>
          bus.transaction(async ctx =>
            sut.change(ctx, 'none', order => order.pay())
          ),
        error: AggregateNotFound
      },
      {
        name: 'a rule',
        work: async (orderId: string) =>
          bus.transaction(async ctx => {
            await sut.change(ctx, orderId, order => order.pay())
            await sut.change(ctx, orderId, order => order.cancel('Too late'))
          }),
        error: OrderAlreadyPaid
      }
    ])('should reject because of $name', async ({ work, error }) => {
      const orderId = await givenOrder()
      await expect(work(orderId)).rejects.toBeInstanceOf(error)
      expect(await savedOrder(orderId)).toMatchObject({ version: 1 })
    })
  })
})
