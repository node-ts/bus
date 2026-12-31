import {
  Bus,
  Handler,
  handlerContext,
  RecordingHandlerContext,
  serializeError,
  TransactionContext
} from '@node-ts/bus-core'
import { AggregateStore } from './aggregate-store'
import { Changed } from './changed'
import { defineRepository } from './define-repository'
import {
  AggregateAlreadyExists,
  AggregateAlreadySaved,
  AggregateChangedConcurrently,
  AggregateIdChanged,
  AggregateNotFound,
  ChangeNotSynchronous,
  EventNotTranslated,
  TransactionMissing
} from './error'
import { inMemoryStore } from './in-memory-store'
import { FunctionRepository, Repository } from './repository'
import {
  messages,
  Order,
  OrderAlreadyPaid,
  OrderEvent,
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
  let store: AggregateStore<OrderState>
  let ctx: RecordingHandlerContext
  let sut: Repository<Order>

  const saved = async (id = orderId) => store.load(ctx, id)

  beforeEach(() => {
    store = inMemoryStore(Order.place(orderId).state)
    ctx = handlerContext({ transaction: {} })
    sut = orderRepository(store)
  })

  describe('when an aggregate is added', () => {
    beforeEach(async () => sut.add(ctx, Order.place('order-2')))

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

    beforeEach(async () => {
      state = await sut.change(ctx, orderId, order => {
        order.changeNote('Ring twice')
        order.cancel('Too slow')
      })
    })

    it('should save it as the next version', async () => {
      expect(await saved()).toEqual({ state, version: 2 })
      expect(state).toMatchObject({ status: 'cancelled', note: 'Ring twice' })
    })

    it('should not publish private events', () => {
      expect(ctx.published.map(({ message }) => message)).toEqual([
        messages.OrderCancelled({ orderId })
      ])
    })
  })

  describe('when an aggregate is changed twice in one transaction', () => {
    it('should keep both changes', async () => {
      await sut.change(ctx, orderId, order => order.changeNote('Ring twice'))
      await sut.change(ctx, orderId, order => order.pay())
      expect(await saved()).toMatchObject({
        state: { status: 'paid', note: 'Ring twice' },
        version: 3
      })
    })

    it('should keep both when neither waits for the other', async () => {
      // As two handlers of one message do, whose contexts differ
      await Promise.all([
        sut.change(ctx, orderId, order => order.changeNote('Ring twice')),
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
          order.changeNote('Ring twice')
          order.cancel('Too late')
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
      sut = defineRepository<Order>({
        name: 'Order',
        aggregate: Order,
        store,
        publish: incomplete as typeof publish
      })
      error = await rejectionOf(
        sut.change(ctx, orderId, order => {
          order.cancel('First')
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
      const functions = defineRepository<OrderState, OrderEvent>({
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
        sut.change(ctx, orderId, order => order.cancel('Too slow'))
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
      const error = await rejectionOf(sut.add(ctx, Order.place(orderId)))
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
        order.changeNote('Ring twice')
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
      await sut.add(ctx, Order.place('order-2'))
      const functions = defineRepository<OrderState, OrderEvent>({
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
        sut.add(context, Order.place('order-2'))
      ).rejects.toBeInstanceOf(TransactionMissing)
      await expect(
        sut.change(context, orderId, order => order.pay())
      ).rejects.toBeInstanceOf(TransactionMissing)
      expect(await saved('order-2')).toBeUndefined()
      expect(await saved()).toMatchObject({ version: 1 })
    })
  })
})

// Only compiled
export const types = (
  store: AggregateStore<OrderState>,
  repository: Repository<Order>,
  functions: FunctionRepository<OrderState, OrderEvent>,
  transactionContext: TransactionContext,
  handler: Parameters<Handler<never>['handle']>[2]
): void => {
  const options = { name: 'Order', aggregate: Order, store }
  const { NoteChanged: _, ...incomplete } = publish
  // @ts-expect-error NoteChanged is neither translated nor private
  defineRepository<Order>({ ...options, publish: incomplete })
  defineRepository<Order>({
    ...options,
    publish: {
      ...publish,
      // @ts-expect-error there's no such event
      OrderLost: 'private'
    }
  })
  defineRepository<Order>({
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
  // The contexts of the bus, and an aggregate as what a function returned
  void repository.change(handler!, '1', order => order.pay())
  void functions.add(transactionContext, Order.place('1'))
  const created: Changed<OrderState, OrderEvent> = Order.place('1')
  // @ts-expect-error a repository of classes only takes its class
  void repository.add(transactionContext, created)
}
