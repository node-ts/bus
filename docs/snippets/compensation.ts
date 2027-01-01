import { defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import {
  CancelOrder,
  OrderPlaced,
  PaymentReceived,
  PaymentTimedOut,
  RefundPayment,
  RequestPayment,
  ShipOrder
} from './messages/index.js'

const TIME_TO_PAY_MS = 24 * 60 * 60 * 1_000

// #region state
export class RefundableOrderState extends WorkflowState {
  static readonly NAME = 'my-app/orders/refundable-order-state'
  readonly $name = RefundableOrderState.NAME

  orderId!: string
  amount!: number
  status!: 'awaiting-payment' | 'shipped' | 'cancelled' | 'refunded'
}
// #endregion state

// #region workflow
export const refundableOrderWorkflow = defineWorkflow(RefundableOrderState)
  .startedBy(OrderPlaced, async ({ orderId, amount }, _state, ctx) => {
    await ctx.send(RequestPayment({ orderId, amount }))
    await ctx.send(PaymentTimedOut({ orderId }), {
      deliverAfter: TIME_TO_PAY_MS
    })
    return { orderId, amount, status: 'awaiting-payment' as const }
  })
  // An order that was shipped is complete, so its timeout is ignored
  .when(PaymentTimedOut, async ({ orderId }, _state, ctx) => {
    await ctx.send(CancelOrder({ orderId }))
    // Not complete yet, since the payment can still arrive
    return { status: 'cancelled' as const }
  })
  .when(PaymentReceived, async (_event, { orderId, amount, status }, ctx) => {
    if (status === 'cancelled') {
      // The compensation: it undoes what RequestPayment did
      await ctx.send(RefundPayment({ orderId, amount }))
      return ctx.complete({ status: 'refunded' })
    }
    await ctx.send(ShipOrder({ orderId }))
    return ctx.complete({ status: 'shipped' })
  })
// #endregion workflow
