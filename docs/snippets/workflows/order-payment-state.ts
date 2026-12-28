import { WorkflowState } from '@node-ts/bus-core'

// #region state
export class OrderPaymentState extends WorkflowState {
  static readonly NAME = 'my-app/orders/order-payment-state'
  readonly $name = OrderPaymentState.NAME

  orderId!: string
  status!: 'awaiting-payment' | 'paid' | 'shipped' | 'cancelled'
}
// #endregion state
