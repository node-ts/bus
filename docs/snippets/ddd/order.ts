import { Aggregate, DomainEvent } from '@node-ts/ddd'

// #region events
export class OrderPlaced extends DomainEvent('OrderPlaced')<{
  total: number
}> {}

export class OrderPaid extends DomainEvent('OrderPaid') {}

export class OrderCancelled extends DomainEvent('OrderCancelled')<{
  reason: string
}> {}

export class CancellationRefused extends DomainEvent('CancellationRefused') {}

export class RefundDue extends DomainEvent('RefundDue')<{ amount: number }> {}

export class NoteChanged extends DomainEvent('NoteChanged') {}

export type OrderEvent =
  | OrderPlaced
  | OrderPaid
  | OrderCancelled
  | CancellationRefused
  | RefundDue
  | NoteChanged
// #endregion events

// #region state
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
  readonly note?: string
}

/** What it takes to place an order */
export type NewOrder = Pick<OrderState, 'id' | 'lines'>
// #endregion state

export class OrderInvalid extends Error {}

export const totalOf = (lines: readonly OrderLine[]): number =>
  lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0)

// #region aggregate
export class Order extends Aggregate<OrderState, OrderEvent> {
  // #region place
  static place({ id, lines }: NewOrder): Order {
    if (lines.length === 0) {
      throw new OrderInvalid('An order needs at least one line')
    }
    if (
      lines.some(
        ({ quantity }) => !(Number.isInteger(quantity) && quantity > 0)
      )
    ) {
      throw new OrderInvalid('A quantity is a whole number of at least 1')
    }
    const order = new Order({ id, lines, status: 'awaiting-payment' })
    order.record(new OrderPlaced({ total: totalOf(lines) }))
    return order
  }
  // #endregion place

  // #region cancel
  cancel({ reason }: { reason: string }): void {
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderCancelled({ reason }), { status: 'cancelled' })
    } else if (this.state.status === 'paid') {
      // The order stays as it is, and whoever asked hears about it
      this.record(new CancellationRefused())
    }
  }
  // #endregion cancel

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

  changeNote({ note }: { note?: string }): void {
    // Without a note, this removes the one it had
    this.record(new NoteChanged(), { note })
  }
}
// #endregion aggregate
