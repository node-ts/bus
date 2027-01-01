import { Aggregate, DomainEvent } from '@node-ts/ddd'
import { OrderState, totalOf } from '../order.js'

// The part of ../order.ts that the introduction needs. docs/test/ddd-introduction.integration.ts checks that they agree.

// #region order
// #region events
export class OrderPaid extends DomainEvent('OrderPaid') {}

export class OrderCancelled extends DomainEvent('OrderCancelled')<{
  reason: string
}> {}

export class CancellationRefused extends DomainEvent('CancellationRefused') {}

export class RefundDue extends DomainEvent('RefundDue')<{ amount: number }> {}

export type OrderEvent =
  OrderPaid | OrderCancelled | CancellationRefused | RefundDue
// #endregion events

export class Order extends Aggregate<OrderState, OrderEvent> {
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
}
// #endregion order
