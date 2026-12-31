import { Aggregate } from '@node-ts/ddd'

class OrderCancelled {
  readonly type = 'OrderCancelled'
  constructor(readonly reason: string) {}
}

interface OrderState {
  readonly id: string
  readonly status: 'awaiting-payment' | 'paid' | 'cancelled'
}

// #region aggregate
export class Order extends Aggregate<OrderState, OrderCancelled> {
  cancel(reason: string): void {
    if (this.state.status === 'awaiting-payment') {
      this.record(new OrderCancelled(reason), {
        ...this.state,
        status: 'cancelled'
      })
    }
  }
}
// #endregion aggregate
