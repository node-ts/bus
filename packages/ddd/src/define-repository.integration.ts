import {
  Bus,
  BusInstance,
  defaultRecoverability,
  handlerFor,
  InMemoryQueue,
  Logger,
  TransactionRolledBack
} from '@node-ts/bus-core'
import { Event, Message } from '@node-ts/bus-messages'
import {
  PostgresPersistence,
  postgresTransaction,
  TransactionStatementRefused
} from '@node-ts/bus-postgres'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { BusContext } from './bus-context'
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
  postgresBusStore,
  publish
} from './test'

jest.setTimeout(30_000)

const schemaName = 'ddd_repository_tests'

class Misnamed extends Event {
  static readonly NAME = '@node-ts/ddd/misnamed'
  readonly $name = '@node-ts/ddd/another-name'
  readonly $version = 0
}

describe('defineRepository', () => {
  const published: Message[] = []
  /** The orders whose next message fails after its handlers have run */
  const failOnce = new Set<string>()
  /** The orders whose handler catches every error, as it shouldn't */
  const swallowErrors = new Set<string>()
  /** The orders that someone else saves as soon as they're next loaded */
  const overtaken = new Set<string>()
  const handled: string[] = []
  /** What the handler of the next RunWork does, by order */
  const work = new Map<string, (ctx: BusContext) => Promise<unknown>>()
  /** The orders whose events outgoing middleware refuses, once for each time that's left */
  const refusals = new Map<string, number>()
  /** The orders that can't be loaded once */
  const unloadable = new Set<string>()
  let pool: Pool
  let queue: InMemoryQueue
  let bus: BusInstance

  const sut = orderRepository({
    ...postgresBusStore,
    load: async (ctx, id) => {
      if (unloadable.delete(id)) {
        throw new Error('The connection was lost')
      }
      const loaded = await postgresBusStore.load(ctx, id)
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
    await bus.transaction(async ctx =>
      sut.add(ctx, Order.place({ id: orderId }))
    )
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
            await sut.change(ctx, orderId, order => order.changeNote({ note }))
          }
        ),
        handlerFor(
          messages.ChangeNote,
          async ({ orderId }, _attributes, ctx) => {
            await sut.change(ctx, orderId, order =>
              order.changeNote({ note: 'Second' })
            )
          }
        ),
        handlerFor(messages.RunWork, async ({ orderId }, _attributes, ctx) => {
          handled.push(orderId)
          await work.get(orderId)!(ctx)
        }),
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
        },
        outgoing: async ({ message }, next) => {
          const { orderId } = message as unknown as { orderId: string }
          const left = refusals.get(orderId) ?? 0
          if (left && message.$name !== messages.RunWork.NAME) {
            refusals.set(orderId, left - 1)
            throw new Error('Refused by middleware')
          }
          await next()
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

  describe('when bus.transaction() commits by itself after the change', () => {
    let orderId: string
    let error: unknown

    beforeAll(async () => {
      orderId = await givenOrder()
      error = await bus
        .transaction(async ctx => {
          await sut.change(ctx, orderId, order => {
            order.pay()
          })
          await postgresTransaction(ctx).query('commit')
        })
        .catch((e: unknown) => e)
      await queue.idle()
    })

    it('should refuse it, and keep and publish nothing', async () => {
      expect(error).toBeInstanceOf(TransactionStatementRefused)
      expect(await savedOrder(orderId)).toMatchObject({
        status: 'awaiting-payment'
      })
      expect(publishedFor(orderId)).toEqual([])
    })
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
        ...postgresBusStore,
        update: async (...args) => {
          numLoaded++
          if (numLoaded === 2) {
            bothLoaded()
          }
          await areLoaded
          return postgresBusStore.update(...args)
        }
      })
      const results = await Promise.allSettled([
        bus.transaction(async ctx =>
          waiting.change(ctx, orderId, order => order.pay())
        ),
        bus.transaction(async ctx =>
          waiting.change(ctx, orderId, order =>
            order.cancel({ reason: 'Too slow' })
          )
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

  describe('when an event cannot be published, and the error is caught in bus.transaction()', () => {
    const swallow = (): undefined => undefined

    it.each([
      {
        name: 'middleware refuses it',
        refused: 1,
        repository: sut
      },
      {
        name: "its message's NAME isn't its $name",
        refused: 0,
        repository: orderRepository(postgresBusStore, {
          ...publish,
          OrderPaid: () => new Misnamed()
        })
      }
    ])(
      'should keep neither the change nor other events when $name',
      async ({ refused, repository }) => {
        const orderId = await givenOrder()
        refusals.set(orderId, refused)
        await expect(
          bus.transaction(async ctx =>
            repository.change(ctx, orderId, order => order.pay()).catch(swallow)
          )
        ).rejects.toBeInstanceOf(TransactionRolledBack)
        await queue.idle()
        expect(await savedOrder(orderId)).toMatchObject({ version: 1 })
        expect(publishedFor(orderId)).toHaveLength(0)
      }
    )

    it('should not keep a new aggregate either', async () => {
      const orderId = randomUUID()
      refusals.set(orderId, 1)
      await expect(
        bus.transaction(async ctx =>
          sut.add(ctx, Order.place({ id: orderId })).catch(swallow)
        )
      ).rejects.toBeInstanceOf(TransactionRolledBack)
      expect(await savedOrder(orderId)).toBeUndefined()
    })

    it('should have the message of a handler around it retried', async () => {
      const orderId = await givenOrder()
      refusals.set(orderId, 1)
      work.set(orderId, async () =>
        bus.transaction(async ctx =>
          sut.change(ctx, orderId, order => order.pay()).catch(swallow)
        )
      )
      await bus.send(messages.RunWork({ orderId }))
      await queue.idle()
      expect(timesHandled(orderId)).toEqual(2)
      expect(await savedOrder(orderId)).toMatchObject({ version: 2 })
      expect(publishedFor(orderId)).toEqual([messages.OrderPaid.NAME])
    })
  })

  describe('when an expected error is caught in bus.transaction()', () => {
    it('should keep the rest', async () => {
      const orderId = await givenOrder()
      await bus.transaction(async ctx => {
        await sut
          .change(ctx, 'none', order => order.pay())
          .catch(() => undefined)
        await sut.add(ctx, Order.place({ id: orderId })).catch(() => undefined)
        await sut.change(ctx, orderId, order => order.pay())
        await sut
          .change(ctx, orderId, order => order.cancel({ reason: 'Too late' }))
          .catch(() => undefined)
      })
      expect(await savedOrder(orderId)).toMatchObject({ status: 'paid' })
    })
  })

  describe('when an aggregate cannot be loaded, and the handler catches the error', () => {
    it('should still have the message retried', async () => {
      const orderId = await givenOrder()
      unloadable.add(orderId)
      swallowErrors.add(orderId)
      await bus.send(messages.PayOrder({ orderId }))
      await queue.idle()
      expect(timesHandled(orderId)).toEqual(2)
      expect(await savedOrder(orderId)).toMatchObject({ status: 'paid' })
    })
  })

  describe('when one of several calls at once is refused, and Promise.all() is caught', () => {
    const changeAtOnce = async (
      ctx: BusContext,
      orderIds: string[]
    ): Promise<unknown> =>
      Promise.all(
        orderIds.map(async id => sut.change(ctx, id, order => order.pay()))
      ).catch(() => undefined)

    it.each([
      {
        name: 'a handler',
        run: async (orderIds: string[]) => {
          const orderId = randomUUID()
          work.set(orderId, async ctx => changeAtOnce(ctx, orderIds))
          await bus.send(messages.RunWork({ orderId }))
        }
      },
      {
        name: 'bus.transaction()',
        run: async (orderIds: string[]) =>
          bus.transaction(async ctx => changeAtOnce(ctx, orderIds))
      }
    ])(
      'should save and publish the changes of the others in $name',
      async ({ run }) => {
        const first = await givenOrder()
        const last = await givenOrder()
        for (const orderIds of [
          ['none', first],
          [first, 'none', last]
        ]) {
          await run(orderIds)
          await queue.idle()
        }
        expect(await savedOrder(first)).toMatchObject({ version: 3 })
        expect(await savedOrder(last)).toMatchObject({ version: 2 })
        expect(publishedFor(first)).toHaveLength(2)
        expect(publishedFor(last)).toHaveLength(1)
      }
    )
  })

  describe('when a change is refused in bus.transaction()', () => {
    it.each([
      {
        name: 'a taken id',
        work: async (orderId: string) =>
          bus.transaction(async ctx =>
            sut.add(ctx, Order.place({ id: orderId }))
          ),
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
            await sut.change(ctx, orderId, order =>
              order.cancel({ reason: 'Too late' })
            )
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
