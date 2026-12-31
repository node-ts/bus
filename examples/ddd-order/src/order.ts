import { Aggregate, DomainEvent } from '@node-ts/ddd'

// What can happen to an order

export class OrderPlaced extends DomainEvent('OrderPlaced')<{
  total: number
}> {}

export class OrderPaid extends DomainEvent('OrderPaid') {}

export class OrderCancelled extends DomainEvent('OrderCancelled')<{
  reason: string
}> {}

export class CancellationRefused extends DomainEvent('CancellationRefused') {}

export class RefundDue extends DomainEvent('RefundDue')<{ amount: number }> {}

export type OrderEvent =
  OrderPlaced | OrderPaid | OrderCancelled | CancellationRefused | RefundDue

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
  readonly status: 'awaiting-payment' | 'paid' | 'cancelled' | 'refund-due'
}

/** What it takes to place an order */
export type NewOrder = Pick<OrderState, 'id' | 'lines'>

// The rules

export class OrderInvalid extends Error {}

const totalOf = (lines: readonly OrderLine[]): number =>
  lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0)

export class Order extends Aggregate<OrderState, OrderEvent> {
  static place({ id, lines }: NewOrder): Order {
    if (lines.length === 0) {
      throw new OrderInvalid('An order needs at least one line')
    }
    if (
      lines.some(line => !Number.isInteger(line.quantity) || line.quantity < 1)
    ) {
      throw new OrderInvalid('A quantity is a whole number of at least 1')
    }
    const order = new Order({ id, lines, status: 'awaiting-payment' })
    order.record(new OrderPlaced({ total: totalOf(lines) }))
    return order
  }

  pay(): void {
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderPaid(), { status: 'paid' })
    } else if (this.state.status === 'cancelled') {
      // The money came too late, so it goes back
      this.record(new RefundDue({ amount: totalOf(this.state.lines) }), {
        status: 'refund-due'
      })
    }
  }

  cancel({ reason }: { reason: string }): void {
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderCancelled({ reason }), { status: 'cancelled' })
    } else if (this.state.status === 'paid') {
      // The order stays as it is, and whoever asked hears about it
      this.record(new CancellationRefused())
    }
  }
}
