import { Aggregate } from '@node-ts/ddd'

// #region events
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

export class CancellationRefused {
  readonly type = 'CancellationRefused'
}

export class RefundDue {
  readonly type = 'RefundDue'
  constructor(readonly amount: number) {}
}

export class NoteChanged {
  readonly type = 'NoteChanged'
}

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
// #endregion state

export class OrderInvalid extends Error {}

export const totalOf = (lines: readonly OrderLine[]): number =>
  lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0)

// #region aggregate
export class Order extends Aggregate<OrderState, OrderEvent> {
  // #region place
  static place(id: string, lines: readonly OrderLine[]): Order {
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
    order.record(new OrderPlaced(totalOf(lines)))
    return order
  }
  // #endregion place

  // #region cancel
  cancel(reason: string): void {
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderCancelled(reason), {
        ...this.state,
        status: 'cancelled'
      })
    } else if (this.state.status === 'paid') {
      // The order stays as it is, and whoever asked hears about it
      this.record(new CancellationRefused())
    }
  }
  // #endregion cancel

  pay(): void {
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderPaid(), { ...this.state, status: 'paid' })
    } else if (this.state.status === 'cancelled') {
      // The money came too late, so it goes back
      this.record(new RefundDue(totalOf(this.state.lines)), {
        ...this.state,
        status: 'refund-due'
      })
    }
  }

  changeNote(note: string): void {
    this.record(new NoteChanged(), { ...this.state, note })
  }
}
// #endregion aggregate
