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

export class RefundDue {
  readonly type = 'RefundDue'
  constructor(readonly amount: number) {}
}

export class NoteChanged {
  readonly type = 'NoteChanged'
}

export type OrderEvent =
  OrderPlaced | OrderPaid | OrderCancelled | RefundDue | NoteChanged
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

// #region errors
export class OrderHasNoLines extends Error {}
export class OrderAlreadyPaid extends Error {}
// #endregion errors

export const totalOf = (lines: readonly OrderLine[]): number =>
  lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0)

// #region aggregate
export class Order extends Aggregate<OrderState, OrderEvent> {
  static place(id: string, lines: readonly OrderLine[]): Order {
    if (lines.length === 0) {
      throw new OrderHasNoLines('An order needs at least one line')
    }
    const order = new Order({ id, lines, status: 'awaiting-payment' })
    order.record(new OrderPlaced(totalOf(lines)))
    return order
  }

  // #region cancel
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
