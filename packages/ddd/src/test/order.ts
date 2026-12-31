import { Aggregate } from '../aggregate'
import { DomainEvent } from '../domain-event'

export interface OrderState {
  readonly id: string
  readonly status: 'awaiting-payment' | 'paid' | 'cancelled'
  readonly lines: readonly { readonly sku: string; readonly quantity: number }[]
  readonly note?: string
}

export class OrderPlaced extends DomainEvent('OrderPlaced')<{
  numLines: number
}> {}

export class OrderPaid extends DomainEvent('OrderPaid') {}

export class OrderCancelled extends DomainEvent('OrderCancelled')<{
  reason: string
}> {}

/** A class of its own, which an event can be too */
export class NoteChanged {
  readonly type = 'NoteChanged'
}

export type OrderEvent = OrderPlaced | OrderPaid | OrderCancelled | NoteChanged

export class OrderAlreadyPaid extends Error {}

export class Order extends Aggregate<OrderState, OrderEvent> {
  static place({ id }: { id: string }): Order {
    const lines = [{ sku: 'kettle', quantity: 2 }]
    const order = new Order({ id, status: 'awaiting-payment', lines })
    order.record(new OrderPlaced({ numLines: lines.length }))
    return order
  }

  pay(): void {
    this.record(new OrderPaid(), { status: 'paid' })
  }

  cancel({ reason }: { reason: string }): void {
    if (this.state.status === 'paid') {
      throw new OrderAlreadyPaid()
    }
    if (this.state.status === 'cancelled') {
      return
    }
    this.record(new OrderCancelled({ reason }), { status: 'cancelled' })
  }

  changeNote({ note }: { note?: string | undefined }): void {
    this.record(new NoteChanged(), { note })
  }
}
