import { Aggregate, DomainEvent } from '@node-ts/ddd'

class OrderCancelled extends DomainEvent('OrderCancelled')<{
  reason: string
}> {}

interface OrderState {
  readonly id: string
  readonly status: 'awaiting-payment' | 'paid' | 'cancelled'
}

// #region aggregate
export class Order extends Aggregate<OrderState, OrderCancelled> {
  cancel({ reason }: { reason: string }): void {
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderCancelled({ reason }), { status: 'cancelled' })
    }
  }
}
// #endregion aggregate
