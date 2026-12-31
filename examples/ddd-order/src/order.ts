import { Aggregate } from '@node-ts/ddd'

// What can happen to an order

export class OrderPlaced {
  readonly type = 'OrderPlaced'
  constructor(readonly total: number) {}
}

export class OrderPaid {
  readonly type = 'OrderPaid'
}

export class OrderCancelled {
  readonly type = 'OrderCancelled'
  constructor(readonly reason: string) {}
}

export type OrderEvent = OrderPlaced | OrderPaid | OrderCancelled

// What an order consists of

export interface OrderLine {
  readonly sku: string
  readonly quantity: number
  /** In cents */
  readonly unitPrice: number
}

export interface OrderState {
  readonly id: string
  readonly lines: readonly OrderLine[]
  readonly status: 'awaiting-payment' | 'paid' | 'cancelled'
}

// The rules

export class OrderHasNoLines extends Error {}
export class OrderAlreadyPaid extends Error {}

export class Order extends Aggregate<OrderState, OrderEvent> {
  static place(id: string, lines: readonly OrderLine[]): Order {
    if (lines.length === 0) {
      throw new OrderHasNoLines('An order needs at least one line')
    }
    const total = lines.reduce(
      (sum, line) => sum + line.quantity * line.unitPrice,
      0
    )
    const order = new Order({ id, lines, status: 'awaiting-payment' })
    order.record(new OrderPlaced(total))
    return order
  }

  pay(): void {
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderPaid(), { ...this.state, status: 'paid' })
    }
  }

  cancel(reason: string): void {
    if (this.state.status === 'paid') {
      throw new OrderAlreadyPaid("A paid order can't be cancelled")
    }
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderCancelled(reason), {
        ...this.state,
        status: 'cancelled'
      })
    }
  }
}
