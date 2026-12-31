import { AggregateAlreadySaved } from './error'
import { inMemoryStore } from './in-memory-store'
import {
  Order,
  OrderCancelled,
  OrderPlaced,
  orderRepository,
  OrderState
} from './test'

describe('Aggregate', () => {
  describe('when it records an event', () => {
    let sut: Order

    beforeEach(() => {
      sut = Order.place('order-1')
      sut.cancel('Too slow')
    })

    it('should change its state', () => {
      expect(sut.state.status).toEqual('cancelled')
    })

    it('should keep its events in order', () => {
      expect(sut.events).toEqual([
        new OrderPlaced(1),
        new OrderCancelled('Too slow')
      ])
    })
  })

  describe('when it records an event without a state', () => {
    it('should keep the state it has', () => {
      expect(Order.place('order-1').state.status).toEqual('awaiting-payment')
    })
  })

  describe('when it records an event after it was saved', () => {
    const ctx = {
      transaction: {},
      publish: async () => undefined,
      failTransaction: async () => undefined
    }
    let sut: Order

    beforeEach(async () => {
      sut = Order.place('order-1')
      await orderRepository(inMemoryStore()).add(ctx, sut)
    })

    it('should throw, since the event would be lost', () => {
      expect(() => sut.pay()).toThrow(AggregateAlreadySaved)
    })

    it('should keep its state', () => {
      expect(() => sut.pay()).toThrow()
      expect(sut.state.status).toEqual('awaiting-payment')
    })

    it('should still be possible to add again, such as after a rollback', async () => {
      const store = inMemoryStore<OrderState>()
      await orderRepository(store).add(ctx, sut)
      expect(await store.load(ctx, 'order-1')).toBeDefined()
    })
  })
})
