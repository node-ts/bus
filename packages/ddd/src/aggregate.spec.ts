import { Aggregate } from './aggregate'
import { DomainEvent } from './domain-event'
import { AggregateAlreadySaved, AggregateIdChanged } from './error'
import { inMemoryStore } from './in-memory-store'
import {
  Order,
  OrderCancelled,
  OrderPaid,
  OrderPlaced,
  orderRepository,
  OrderState
} from './test'

describe('Aggregate', () => {
  describe('when it records an event', () => {
    let sut: Order

    beforeEach(() => {
      sut = Order.place({ id: 'order-1' })
      sut.cancel({ reason: 'Too slow' })
    })

    it('should change its state', () => {
      expect(sut.state.status).toEqual('cancelled')
    })

    it('should keep its events in order', () => {
      expect(sut.events).toEqual([
        new OrderPlaced({ numLines: 1 }),
        new OrderCancelled({ reason: 'Too slow' })
      ])
    })
  })

  describe('when it records an event without a state', () => {
    it('should keep the state it has', () => {
      expect(Order.place({ id: 'order-1' }).state.status).toEqual(
        'awaiting-payment'
      )
    })
  })

  describe('when it records changes', () => {
    const loaded: OrderState = Object.freeze({
      id: 'order-1',
      status: 'awaiting-payment',
      lines: [{ sku: 'kettle', quantity: 2 }],
      note: 'Ring twice'
    })
    let sut: Order

    beforeEach(() => {
      sut = new Order(loaded)
    })

    it('should keep the other fields, and leave the state it was given alone', () => {
      sut.pay()
      expect(sut.state).toStrictEqual({ ...loaded, status: 'paid' })
      expect(loaded.status).toEqual('awaiting-payment')
    })

    it('should remove an optional field that is undefined', () => {
      sut.changeNote({ note: undefined })
      const { note: _, ...others } = loaded
      expect(sut.state).toStrictEqual(others)
    })

    it('should not take another id', () => {
      class Renamed extends Aggregate<OrderState, OrderPaid> {
        rename(): void {
          // @ts-expect-error the id can't change
          this.record(new OrderPaid(), { id: 'order-2' })
        }
      }
      const renamed = new Renamed(loaded)
      expect(() => renamed.rename()).toThrow(AggregateIdChanged)
      expect(renamed.state).toBe(loaded)
      expect(renamed.events).toHaveLength(0)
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
      sut = Order.place({ id: 'order-1' })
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

describe('DomainEvent', () => {
  const sut = new OrderCancelled({ reason: 'Too slow' })

  it('should make events with a type and fields', () => {
    expect({ ...sut }).toEqual({ type: 'OrderCancelled', reason: 'Too slow' })
    expect({ ...new OrderPaid() }).toEqual({ type: 'OrderPaid' })
  })

  it('should make classes of their own', () => {
    expect(sut).toBeInstanceOf(OrderCancelled)
    expect(sut).not.toBeInstanceOf(OrderPaid)
  })

  it('should not let a field replace the type', () => {
    const fields = { type: 'OrderPaid', reason: 'Too slow' }
    expect(new OrderCancelled(fields).type).toEqual('OrderCancelled')
  })
})

type Payment =
  | { readonly id: string; readonly status: 'due'; readonly note?: string }
  | {
      readonly id: string
      readonly status: 'paid'
      readonly paidAt: string
      readonly note?: string
    }

// Only compiled
export class Types extends Aggregate<OrderState, OrderPaid> {
  record_(status: 'paid' | undefined): void {
    const event = new OrderPaid()
    this.record(event, { status: 'paid', note: undefined })
    this.record(
      event,
      status ? { status, note: 'Ring twice' } : { status: 'paid' }
    )
    // @ts-expect-error there's no such field
    this.record(event, { status: 'paid', state: 'paid' })
    // @ts-expect-error it has another type
    this.record(event, { status: 'payd' })
    // @ts-expect-error it isn't optional
    this.record(event, { status })
    // @ts-expect-error it isn't an event of this aggregate
    this.record(new OrderCancelled({ reason: 'Too slow' }))
    // @ts-expect-error a field is missing
    void new OrderCancelled()
    // @ts-expect-error it has no fields
    void new OrderPaid({ reason: 'Too slow' })
    class Typed extends DomainEvent('Typed')<{ type: string }> {}
    // @ts-expect-error a field can't be called type
    void new Typed({ type: 'Other' })
  }
}

// Only compiled
export class UnionTypes extends Aggregate<Payment, OrderPaid> {
  record_(): void {
    const event = new OrderPaid()
    this.record(event, { note: 'Ring twice' })
    this.record(event, { status: 'paid', paidAt: 'today' })
    this.record(event, { status: 'due', paidAt: undefined })
    // @ts-expect-error a paid one has paidAt
    this.record(event, { status: 'paid' })
    // @ts-expect-error the paidAt that it had would stay
    this.record(event, { status: 'due' })
  }
}
