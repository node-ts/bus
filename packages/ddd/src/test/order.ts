import { Aggregate } from '../aggregate'

export interface OrderState {
  readonly id: string
  readonly status: 'awaiting-payment' | 'paid' | 'cancelled'
  readonly lines: readonly { readonly sku: string; readonly quantity: number }[]
  readonly note?: string
}

export class OrderPlaced {
  readonly type = 'OrderPlaced'

  constructor(readonly numLines: number) {}
}

export class OrderPaid {
  readonly type = 'OrderPaid'
}

export class OrderCancelled {
  readonly type = 'OrderCancelled'

  constructor(readonly reason: string) {}
}

export class NoteChanged {
  readonly type = 'NoteChanged'
}

export type OrderEvent = OrderPlaced | OrderPaid | OrderCancelled | NoteChanged

export class OrderAlreadyPaid extends Error {}

export class Order extends Aggregate<OrderState, OrderEvent> {
  static place(id: string): Order {
    const lines = [{ sku: 'kettle', quantity: 2 }]
    const order = new Order({ id, status: 'awaiting-payment', lines })
    order.record(new OrderPlaced(lines.length))
    return order
  }

  pay(): void {
    this.record(new OrderPaid(), { ...this.state, status: 'paid' })
  }

  cancel(reason: string): void {
    if (this.state.status === 'paid') {
      throw new OrderAlreadyPaid()
    }
    this.record(new OrderCancelled(reason), {
      ...this.state,
      status: 'cancelled'
    })
  }

  changeNote(note: string): void {
    this.record(new NoteChanged(), { ...this.state, note })
  }
}
