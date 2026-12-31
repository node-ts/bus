import {
  Bus,
  Handler,
  handlerContext,
  RecordingHandlerContext,
  serializeError,
  TransactionContext
} from '@node-ts/bus-core'
import { Client, Pool, PoolClient } from 'pg'
import { AggregateChange } from './aggregate-change'
import { AggregateStore } from './aggregate-store'
import { BusContext } from './bus-context'
import { busStore } from './bus-store'
import { defineRepository } from './define-repository'
import {
  AggregateAlreadyExists,
  AggregateAlreadySaved,
  AggregateChangedConcurrently,
  AggregateIdChanged,
  AggregateNotFound,
  ChangeNotSynchronous,
  ChangeResultInvalid,
  EventNotTranslated,
  FailTransactionMissing,
  PublishMissing,
  StoreResultInvalid,
  TransactionMissing,
  TranslationNotAMessage
} from './error'
import { inMemoryStore } from './in-memory-store'
import { FunctionRepository, Repository } from './repository'
import {
  messages,
  NoteChanged,
  Order,
  OrderAlreadyPaid,
  OrderCancelled,
  OrderEvent,
  OrderPlaced,
  orderRepository,
  OrderState,
  publish
} from './test'

const orderId = 'anna@example.com'

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error
  )

describe('defineRepository', () => {
  let store: AggregateStore<OrderState, BusContext>
  let ctx: RecordingHandlerContext
  let sut: Repository<Order, BusContext>

  const saved = async (id = orderId) => store.load(ctx, id)

  beforeEach(() => {
    store = inMemoryStore(Order.place({ id: orderId }).state)
    ctx = handlerContext({ transaction: {} })
    sut = orderRepository(store)
  })

  describe('when an aggregate is added', () => {
    beforeEach(async () => sut.add(ctx, Order.place({ id: 'order-2' })))

    it('should save it at version 1', async () => {
      expect(await saved('order-2')).toMatchObject({ version: 1 })
    })

    it('should publish the translation of its events', () => {
      expect(ctx.published.map(({ message }) => message)).toEqual([
        messages.OrderPlaced({ orderId: 'order-2', numLines: 1 })
      ])
    })
  })

  describe('when an aggregate is changed', () => {
    let state: OrderState
    let events: readonly OrderEvent[]

    beforeEach(async () => {
      ;({ state, events } = await sut.change(ctx, orderId, order => {
        order.changeNote({ note: 'Ring twice' })
        order.cancel({ reason: 'Too slow' })
      }))
    })

    it('should save it as the next version', async () => {
      expect(await saved()).toEqual({ state, version: 2 })
      expect(state).toMatchObject({ status: 'cancelled', note: 'Ring twice' })
    })

    it('should return all of its events', () => {
      expect(events).toEqual([
        new NoteChanged(),
        new OrderCancelled({ reason: 'Too slow' })
      ])
    })

    it('should not publish private events', () => {
      expect(ctx.published.map(({ message }) => message)).toEqual([
        messages.OrderCancelled({ orderId })
      ])
    })
  })

  describe('when an aggregate is changed twice in one transaction', () => {
    it('should keep both changes', async () => {
      await sut.change(ctx, orderId, order =>
        order.changeNote({ note: 'Ring twice' })
      )
      await sut.change(ctx, orderId, order => order.pay())
      expect(await saved()).toMatchObject({
        state: { status: 'paid', note: 'Ring twice' },
        version: 3
      })
    })

    it('should keep both when neither waits for the other', async () => {
      // As two handlers of one message do, whose contexts differ
      await Promise.all([
        sut.change(ctx, orderId, order =>
          order.changeNote({ note: 'Ring twice' })
        ),
        sut.change({ ...ctx }, orderId, order => order.pay())
      ])
      expect(await saved()).toMatchObject({
        state: { status: 'paid', note: 'Ring twice' },
        version: 3
      })
    })

    it('should keep the second when the first is refused', async () => {
      const results = await Promise.allSettled([
        sut.change(ctx, 'none', order => order.pay()),
        sut.change(ctx, orderId, order => order.pay())
      ])
      expect(results.map(({ status }) => status)).toEqual([
        'rejected',
        'fulfilled'
      ])
    })
  })

  describe('when a rule refuses the change', () => {
    beforeEach(async () => {
      await sut.change(ctx, orderId, order => order.pay())
      ctx = handlerContext({ transaction: {} })
    })

    it('should save nothing, and leave the message to the handler', async () => {
      const error = await rejectionOf(
        sut.change(ctx, orderId, order => {
          order.changeNote({ note: 'Ring twice' })
          order.cancel({ reason: 'Too late' })
        })
      )
      expect(error).toBeInstanceOf(OrderAlreadyPaid)
      expect(await saved()).toMatchObject({ version: 2 })
      expect(ctx.published).toHaveLength(0)
      expect(ctx.messageReturned).toEqual(false)
    })
  })

  describe('when an event is missing from the publish map', () => {
    let error: unknown

    beforeEach(async () => {
      const { OrderPaid: _, ...incomplete } = publish
      sut = defineRepository<Order, BusContext>({
        name: 'Order',
        aggregate: Order,
        store,
        publish: incomplete as typeof publish
      })
      error = await rejectionOf(
        sut.change(ctx, orderId, order => {
          order.cancel({ reason: 'First' })
          order.pay()
        })
      )
    })

    it('should name the aggregate and the event', () => {
      expect(error).toBeInstanceOf(EventNotTranslated)
      expect(error).toMatchObject({
        message: expect.stringMatching(/Order.*"OrderPaid"/),
        aggregateName: 'Order',
        eventType: 'OrderPaid'
      })
    })

    it('should save and publish nothing', async () => {
      expect(await saved()).toMatchObject({ version: 1 })
      expect(ctx.published).toHaveLength(0)
    })

    it('should have the message retried, even if the handler catches the error', () => {
      expect(ctx.messageReturned).toEqual(true)
    })
  })

  describe('when an event is called after a member of every object', () => {
    it('should not take that for a translation', async () => {
      const functions = defineRepository<OrderState, OrderEvent, BusContext>({
        name: 'Order',
        store,
        publish
      })
      const change = functions.change(ctx, orderId, state => ({
        state,
        events: [{ type: 'constructor' } as unknown as OrderEvent]
      }))
      await expect(change).rejects.toBeInstanceOf(EventNotTranslated)
    })
  })

  describe.each([
    { name: 'nothing', translated: undefined },
    { name: 'a promise', translated: Promise.resolve() },
    { name: 'something without a name', translated: { orderId } }
  ])('when a translation returns $name', ({ translated }) => {
    it('should refuse it before anything is saved', async () => {
      sut = orderRepository(store, {
        ...publish,
        OrderPaid: () => translated as never
      })
      const error = await rejectionOf(
        sut.change(ctx, orderId, order => order.pay())
      )
      expect(error).toBeInstanceOf(TranslationNotAMessage)
      expect(error).toMatchObject({
        message: expect.stringMatching(/Order.*"OrderPaid"/)
      })
      expect(await saved()).toMatchObject({ version: 1 })
      expect(ctx.messageReturned).toEqual(true)
    })
  })

  describe('when the store returns something else than it should', () => {
    it.each([
      {
        name: 'a version that is text, as pg returns a bigint',
        broken: {
          load: async () => ({
            state: Order.place({ id: orderId }).state,
            version: '1' as unknown as number
          })
        }
      },
      {
        name: 'a version of null',
        broken: {
          load: async () => ({
            state: Order.place({ id: orderId }).state,
            version: null as unknown as number
          })
        }
      },
      {
        name: "the driver's result of an update",
        broken: { update: async () => ({ rowCount: 0 }) as unknown as boolean }
      }
    ])(
      'should refuse $name, and have the message retried',
      async ({ broken }) => {
        sut = orderRepository({ ...store, ...broken })
        const error = await rejectionOf(
          sut.change(ctx, orderId, order => order.pay())
        )
        expect(error).toBeInstanceOf(StoreResultInvalid)
        expect(error).toMatchObject({
          message: expect.stringContaining('store of Order')
        })
        expect(ctx.published).toHaveLength(0)
        expect(ctx.messageReturned).toEqual(true)
      }
    )

    it("should refuse the driver's result of an insert", async () => {
      sut = orderRepository({
        ...store,
        insert: async () => ({ rowCount: 0 }) as unknown as boolean
      })
      await expect(
        sut.add(ctx, Order.place({ id: 'order-2' }))
      ).rejects.toBeInstanceOf(StoreResultInvalid)
      expect(ctx.published).toHaveLength(0)
    })
  })

  describe('when a function returns something else than a state and events', () => {
    it.each([
      { name: 'nothing', change: () => undefined },
      { name: 'the state', change: (state: OrderState) => state }
    ])('should refuse $name', async ({ change }) => {
      const functions = defineRepository<OrderState, OrderEvent, BusContext>({
        name: 'Order',
        store,
        publish
      })
      await expect(
        functions.change(ctx, orderId, change as never)
      ).rejects.toBeInstanceOf(ChangeResultInvalid)
      expect(await saved()).toMatchObject({ version: 1 })
    })
  })

  describe('when the context can neither return its message nor fail its transaction', () => {
    const old = {
      transaction: {},
      publish: async () => undefined
    }

    it('should refuse it, and say what to do with and without a bus', async () => {
      const add = await rejectionOf(
        sut.add(old, Order.place({ id: 'order-2' }))
      )
      const change = await rejectionOf(
        sut.change(old, orderId, order => order.pay())
      )
      for (const error of [add, change]) {
        expect(error).toBeInstanceOf(FailTransactionMissing)
        expect(error).toMatchObject({
          help: expect.stringMatching(/leave out `publish`.*@node-ts\/bus-core/)
        })
      }
      expect(await saved('order-2')).toBeUndefined()
      expect(await saved()).toMatchObject({ version: 1 })
    })
  })

  describe("when a fake's returnMessage() returns nothing", () => {
    it('should still throw the error that matters', async () => {
      sut = orderRepository({ ...store, update: async () => false })
      const fake = {
        ...ctx,
        returnMessage: (() => undefined) as unknown as () => Promise<void>
      }
      await expect(
        sut.change(fake, orderId, order => order.pay())
      ).rejects.toBeInstanceOf(AggregateChangedConcurrently)
    })
  })

  describe('when the event cannot be published after the aggregate was saved', () => {
    it('should have the message retried, which rolls back the save', async () => {
      const failing = handlerContext({
        transaction: {},
        publish: async () => {
          throw new Error('Refused')
        }
      })
      await expect(
        sut.change(failing, orderId, order => order.pay())
      ).rejects.toThrow('Refused')
      expect(failing.messageReturned).toEqual(true)
    })
  })

  describe('when someone else saved the aggregate since', () => {
    let error: unknown

    beforeEach(async () => {
      sut = orderRepository({ ...store, update: async () => false })
      error = await rejectionOf(
        sut.change(ctx, orderId, order => order.cancel({ reason: 'Too slow' }))
      )
    })

    it('should say so', () => {
      expect(error).toBeInstanceOf(AggregateChangedConcurrently)
      expect(error).toMatchObject({ aggregateId: orderId })
    })

    it('should publish nothing, and have the message retried', () => {
      expect(ctx.published).toHaveLength(0)
      expect(ctx.messageReturned).toEqual(true)
    })
  })

  describe('when the id is taken', () => {
    it('should say so, and leave the message to the handler', async () => {
      const error = await rejectionOf(
        sut.add(ctx, Order.place({ id: orderId }))
      )
      expect(error).toBeInstanceOf(AggregateAlreadyExists)
      expect(ctx.published).toHaveLength(0)
      expect(ctx.messageReturned).toEqual(false)
    })
  })

  describe('when there is no aggregate with the id', () => {
    it('should say so', async () => {
      const error = await rejectionOf(
        sut.change(ctx, 'none', order => order.pay())
      )
      expect(error).toBeInstanceOf(AggregateNotFound)
      expect(ctx.messageReturned).toEqual(false)
    })
  })

  describe('when an error is logged', () => {
    it('should not hold the id, which can be personal data', async () => {
      const notFound = orderRepository(inMemoryStore())
      const error = await rejectionOf(
        notFound.change(ctx, orderId, order => order.pay())
      )
      expect(error).toMatchObject({ aggregateId: orderId })
      expect(JSON.stringify(serializeError(error))).not.toContain(orderId)
    })
  })

  describe('when the function that changes it is async', () => {
    let order: Order
    let error: unknown
    let late: Promise<unknown>

    beforeEach(async () => {
      const change = async (loaded: Order): Promise<void> => {
        order = loaded
        order.changeNote({ note: 'Ring twice' })
        await Promise.resolve()
        order.pay()
      }
      error = await rejectionOf(
        // @ts-expect-error an async function doesn't compile
        sut.change(ctx, orderId, loaded => (late = change(loaded)))
      )
    })

    it('should refuse it, and save nothing', async () => {
      expect(error).toBeInstanceOf(ChangeNotSynchronous)
      expect(await saved()).toMatchObject({ version: 1 })
      expect(ctx.published).toHaveLength(0)
      expect(ctx.messageReturned).toEqual(true)
    })

    it('should refuse what it still records', async () => {
      await expect(late).rejects.toBeInstanceOf(AggregateAlreadySaved)
    })
  })

  describe('when a change gives it the id of another', () => {
    it('should refuse to overwrite that one', async () => {
      await sut.add(ctx, Order.place({ id: 'order-2' }))
      const functions = defineRepository<OrderState, OrderEvent, BusContext>({
        name: 'Order',
        store,
        publish
      })
      const change = functions.change(ctx, orderId, state => ({
        state: { ...state, id: 'order-2', status: 'paid' },
        events: []
      }))
      await expect(change).rejects.toBeInstanceOf(AggregateIdChanged)
      expect(await saved('order-2')).toMatchObject({
        state: { status: 'awaiting-payment' }
      })
    })
  })

  describe('when the context has no transaction', () => {
    const bus = Bus.configure().asSendOnly().build()

    it.each([
      { context: handlerContext(), name: 'of a bus without withOutbox()' },
      { context: handlerContext({ transaction: null }), name: 'of null' },
      { context: bus, name: 'since it is the bus itself' }
    ])('should refuse the context $name', async ({ context }) => {
      await expect(
        sut.add(context, Order.place({ id: 'order-2' }))
      ).rejects.toBeInstanceOf(TransactionMissing)
      await expect(
        sut.change(context, orderId, order => order.pay())
      ).rejects.toBeInstanceOf(TransactionMissing)
      expect(await saved('order-2')).toBeUndefined()
      expect(await saved()).toMatchObject({ version: 1 })
    })

    it('should have the message retried, even if the handler catches the error', async () => {
      ctx = handlerContext()
      await rejectionOf(sut.change(ctx, orderId, order => order.pay()))
      expect(ctx.messageReturned).toEqual(true)
    })
  })
})

describe('defineRepository without publish', () => {
  const tx = {}
  let store: AggregateStore<OrderState, unknown>
  let sut: Repository<Order, unknown>

  beforeEach(() => {
    store = inMemoryStore(Order.place({ id: orderId }).state)
    sut = defineRepository({ name: 'Order', aggregate: Order, store })
  })

  describe('when an aggregate is added', () => {
    it('should save it, and return its state and events', async () => {
      const { state, events } = await sut.add(
        tx,
        Order.place({ id: 'order-2' })
      )
      expect(await store.load(tx, 'order-2')).toEqual({ state, version: 1 })
      expect(events).toEqual([new OrderPlaced({ numLines: 1 })])
    })
  })

  describe.each([
    { name: 'an object', transaction: {} },
    // As that of Knex is
    { name: 'a function', transaction: () => undefined }
  ])('when the transaction is $name', ({ transaction }) => {
    it('should give it to the store, and save one change after the other', async () => {
      const given: unknown[] = []
      sut = defineRepository({
        name: 'Order',
        aggregate: Order,
        store: {
          ...store,
          load: async (loadedIn, id) => {
            given.push(loadedIn)
            return store.load(loadedIn, id)
          }
        }
      })
      const [{ events }] = await Promise.all([
        sut.change(transaction, orderId, order =>
          order.changeNote({ note: 'First' })
        ),
        sut.change(transaction, orderId, order => order.pay())
      ])
      expect(events).toEqual([new NoteChanged()])
      expect(given).toEqual([transaction, transaction])
      expect(await store.load(tx, orderId)).toMatchObject({
        state: { status: 'paid', note: 'First' },
        version: 3
      })
    })
  })

  describe('when plain functions change the aggregate', () => {
    it('should return the state and events', async () => {
      const functions = defineRepository<OrderState, OrderEvent, unknown>({
        name: 'Order',
        store
      })
      const { state, events } = await functions.change(tx, orderId, order => ({
        state: { ...order, status: 'paid' },
        events: [{ type: 'OrderPaid' }]
      }))
      expect(await store.load(tx, orderId)).toEqual({ state, version: 2 })
      expect(events).toEqual([{ type: 'OrderPaid' }])
    })
  })

  describe('when a change records nothing', () => {
    let numUpdates: number
    const loaded: OrderState = {
      id: orderId,
      status: 'paid',
      lines: [{ sku: 'kettle', quantity: 2 }]
    }

    /** A repository of functions, whose store loads a state with something of its own in it */
    const functionsOn = (
      extra: object = {}
    ): FunctionRepository<OrderState, OrderEvent, unknown> =>
      defineRepository<OrderState, OrderEvent, unknown>({
        name: 'Order',
        store: {
          load: async () => ({ state: { ...loaded, ...extra }, version: 1 }),
          insert: async () => true,
          update: async () => {
            numUpdates++
            return true
          }
        }
      })

    beforeEach(() => {
      numUpdates = 0
    })

    it('should write nothing for a class, and leave the version as it is', async () => {
      const { state, events } = await sut.change(tx, orderId, () => undefined)
      expect(events).toEqual([])
      expect(await store.load(tx, orderId)).toEqual({ state, version: 1 })
    })

    it('should not mind that someone else saved it since', async () => {
      sut = defineRepository({
        name: 'Order',
        aggregate: Order,
        store: { ...store, update: async () => false }
      })
      await expect(
        sut.change(tx, orderId, () => undefined)
      ).resolves.toMatchObject({ events: [] })
    })

    it.each([
      { name: 'the same state', change: (state: OrderState) => state },
      {
        name: 'a copy of it',
        change: (state: OrderState) => ({
          ...state,
          lines: state.lines.map(line => ({ ...line }))
        })
      }
    ])(
      'should write nothing for a function that returns $name',
      async ({ change }) => {
        await functionsOn({ placedAt: new Date(0) }).change(
          tx,
          orderId,
          state => ({ state: change(state), events: [] })
        )
        expect(numUpdates).toEqual(0)
      }
    )

    class Email {
      #value = 'anna@example.com'
      change(): void {
        this.#value = 'bob@example.com'
      }
      get value(): string {
        return this.#value
      }
    }

    it.each<{ name: string; extra?: object; change: (state: any) => object }>([
      { name: 'another field', change: s => ({ ...s, status: 'cancelled' }) },
      { name: 'a new field', change: s => ({ ...s, note: 'Ring twice' }) },
      { name: 'a field less', change: ({ lines: _, ...s }) => s },
      {
        name: 'a field changed in place',
        change: s => Object.assign(s, { status: 'cancelled' })
      },
      {
        name: 'a line changed in place',
        change: s => {
          s.lines[0].quantity = 3
          return s
        }
      },
      {
        name: 'a line added in place',
        change: s => {
          s.lines.push({ sku: 'toaster', quantity: 1 })
          return s
        }
      },
      {
        name: 'a date changed in place',
        extra: { placedAt: new Date(0) },
        change: s => {
          s.placedAt.setTime(1)
          return s
        }
      },
      {
        name: 'a set changed in place',
        extra: { tags: new Set(['a']) },
        change: s => {
          s.tags.add('b')
          return s
        }
      },
      {
        name: 'a private field changed in place',
        extra: { email: new Email() },
        change: s => {
          s.email.change()
          return s
        }
      },
      {
        name: 'a value under a symbol',
        change: s => ({ ...s, [Symbol.for('note')]: 'Ring twice' })
      },
      { name: 'null for undefined', change: s => ({ ...s, note: null }) },
      {
        name: 'a list for an object',
        extra: { extra: {} },
        change: s => ({ ...s, extra: [] })
      }
    ])('should still save $name', async ({ extra, change }) => {
      await functionsOn(extra).change(tx, orderId, state => ({
        state: change(state) as OrderState,
        events: []
      }))
      expect(numUpdates).toEqual(1)
    })

    it('should still save a state that refers to itself', async () => {
      const extra: { self?: object } = {}
      extra.self = extra
      await functionsOn({ extra }).change(tx, orderId, state => ({
        state,
        events: []
      }))
      expect(numUpdates).toEqual(1)
    })

    it('should still save an event that changes nothing', async () => {
      await functionsOn().change(tx, orderId, state => ({
        state,
        events: [new NoteChanged()]
      }))
      expect(numUpdates).toEqual(1)
    })

    it('should still refuse another id', async () => {
      const change = functionsOn().change(tx, orderId, state => ({
        state: Object.assign(state, { id: 'order-2' }),
        events: []
      }))
      await expect(change).rejects.toBeInstanceOf(AggregateIdChanged)
    })
  })

  describe('when it is given a pool', () => {
    const pool = new Pool()

    it.each([
      { name: 'of pg', transaction: pool },
      // As Drizzle's db has it
      { name: 'inside an ORM', transaction: { $client: pool } }
    ])(
      'should refuse the one $name, and say what to pass',
      async ({ transaction }) => {
        for (const work of [
          async () => sut.add(transaction, Order.place({ id: 'order-2' })),
          async () => sut.change(transaction, orderId, order => order.pay())
        ]) {
          const error = await rejectionOf(work())
          expect(error).toBeInstanceOf(TransactionMissing)
          expect(error).toMatchObject({
            help: expect.stringMatching(/`begin`.*pool/)
          })
        }
        expect(await store.load(tx, 'order-2')).toBeUndefined()
        expect(await store.load(tx, orderId)).toMatchObject({ version: 1 })
      }
    )

    it.each([
      { name: 'a client', transaction: new Client() },
      { name: 'an ORM on a client', transaction: { $client: new Client() } }
    ])('should take $name', async ({ transaction }) => {
      await sut.change(transaction, orderId, order => order.pay())
      expect(await store.load(tx, orderId)).toMatchObject({ version: 2 })
    })
  })

  describe('when it is given the context of a bus', () => {
    let numFailed: number
    const transactionContext = {
      transaction: {},
      publish: async () => undefined,
      failTransaction: async () => {
        numFailed++
      }
    }

    beforeEach(() => {
      numFailed = 0
    })

    it.each([
      { name: 'a handler', context: handlerContext({ transaction: {} }) },
      { name: 'bus.transaction()', context: transactionContext },
      { name: 'the bus itself', context: Bus.configure().asSendOnly().build() }
    ])('should save nothing with that of $name', async ({ context }) => {
      for (const work of [
        async () => sut.add(context, Order.place({ id: 'order-2' })),
        async () => sut.change(context, orderId, order => order.pay())
      ]) {
        const error = await rejectionOf(work())
        expect(error).toBeInstanceOf(PublishMissing)
        expect(error).toMatchObject({
          message: expect.stringMatching(/Order.*`publish`.*events/)
        })
      }
      expect(await store.load(tx, 'order-2')).toBeUndefined()
      expect(await store.load(tx, orderId)).toMatchObject({ version: 1 })
    })

    it('should have the message retried or the transaction rolled back, even if the error is caught', async () => {
      const handling = handlerContext({ transaction: {} })
      await rejectionOf(sut.change(handling, orderId, order => order.pay()))
      await rejectionOf(
        sut.change(transactionContext, orderId, order => order.pay())
      )
      expect(handling.messageReturned).toEqual(true)
      expect(numFailed).toEqual(1)
    })
  })

  describe('when there is no transaction', () => {
    it.each([undefined, null, 'begin'])(
      'should refuse %p, and say what to pass',
      async transaction => {
        const error = await rejectionOf(
          sut.change(transaction, orderId, order => order.pay())
        )
        expect(error).toBeInstanceOf(TransactionMissing)
        expect(error).toMatchObject({
          help: expect.stringContaining('driver or ORM')
        })
      }
    )
  })
})

// Only compiled
export const types = (
  store: AggregateStore<OrderState, BusContext>,
  repository: Repository<Order, BusContext>,
  functions: FunctionRepository<OrderState, OrderEvent, BusContext>,
  transactionContext: TransactionContext,
  handler: Parameters<Handler<never>['handle']>[2]
): void => {
  const options = { name: 'Order', aggregate: Order, store }
  const { NoteChanged: _, ...incomplete } = publish
  // @ts-expect-error NoteChanged is neither translated nor private
  defineRepository<Order, BusContext>({ ...options, publish: incomplete })
  defineRepository<Order, BusContext>({
    ...options,
    publish: {
      ...publish,
      // @ts-expect-error there's no such event
      OrderLost: 'private'
    }
  })
  defineRepository<Order, BusContext>({
    ...options,
    publish: {
      ...publish,
      // @ts-expect-error a field of the message is missing
      OrderPaid: () => messages.OrderPaid({})
    }
  })
  // @ts-expect-error a function has to return what changed
  void functions.change(transactionContext, '1', () => {})
  // @ts-expect-error there's no such method
  void repository.change(transactionContext, '1', order => order.ship())
  // @ts-expect-error the function can't be async
  void functions.change(transactionContext, '1', async state => ({
    state,
    events: []
  }))
  class Untyped {
    type = 'Untyped'
  }
  defineRepository<OrderState, OrderEvent | Untyped, BusContext>({
    name: 'Order',
    store,
    // @ts-expect-error the type of one event isn't literal, so nothing says which are missing
    publish: {}
  })
  // @ts-expect-error the events aren't known
  defineRepository({ name: 'Order', store, publish: {} })
  defineRepository<
    OrderState,
    { readonly type: 'Opened' | 'Closed'; readonly by: string },
    BusContext
  >({
    name: 'Order',
    store,
    publish: {
      Opened: ({ by }) => messages.OrderPaid({ orderId: by }),
      Closed: 'private'
    }
  })
  // The contexts of the bus, and an aggregate as what a function returned
  void repository.change(handler!, '1', order => order.pay())
  void functions.add(transactionContext, Order.place({ id: '1' }))
  const created: AggregateChange<OrderState, OrderEvent> = Order.place({
    id: '1'
  })
  // @ts-expect-error a repository of classes only takes its class
  void repository.add(transactionContext, created)
}

// Only compiled
export const ownTransactionTypes = (
  store: AggregateStore<OrderState, PoolClient>,
  client: PoolClient,
  pool: Pool,
  ctx: TransactionContext
): void => {
  const orders = defineRepository({ name: 'Order', aggregate: Order, store })
  void orders.change(client, '1', order => order.pay())
  // @ts-expect-error a pool isn't a transaction
  void orders.change(pool, '1', order => order.pay())
  // @ts-expect-error it doesn't publish, so it doesn't take the context of the bus
  void orders.change(ctx, '1', order => order.pay())
  // @ts-expect-error it has nowhere to publish to
  defineRepository({ name: 'Order', aggregate: Order, store, publish })

  const ofBus = busStore(store, () => client)
  // @ts-expect-error in a transaction of the bus, it has to say what to publish
  defineRepository({ name: 'Order', aggregate: Order, store: ofBus })
  const publishing = defineRepository({
    name: 'Order',
    aggregate: Order,
    store: ofBus,
    publish: { ...publish, OrderPaid: 'private' }
  })
  void publishing.change(ctx, '1', order => order.pay())
  // @ts-expect-error it publishes, so it needs the context of the bus
  void publishing.change(client, '1', order => order.pay())
}
