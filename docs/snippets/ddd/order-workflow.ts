import { defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import * as messages from './messages.js'

// #region workflow
export const TIME_TO_PAY_MS = 24 * 60 * 60 * 1_000

export class OrderProcess extends WorkflowState {
  static readonly NAME = 'sales/order-process'
  readonly $name = OrderProcess.NAME
  orderId!: string
}

// The key: there's one process for each order
const byOrderId = {
  lookup: (message: { orderId: string }) => message.orderId,
  mapsTo: 'orderId'
} as const

export const orderWorkflow = defineWorkflow(OrderProcess)
  .startedBy(
    messages.OrderPlaced,
    { ...byOrderId, ifRunning: 'continue' },
    async ({ orderId, total }, { $version }, ctx) => {
      if ($version > 0) {
        // Another OrderPlaced has started it
        return
      }
      await ctx.send(messages.RequestPayment({ orderId, amount: total }))
      await ctx.send(messages.PaymentTimedOut({ orderId }), {
        deliverAfter: TIME_TO_PAY_MS
      })
    }
  )
  // Starts it too, since it can arrive before OrderPlaced
  .startedBy(
    messages.OrderCancelled,
    { ...byOrderId, ifRunning: 'continue' },
    (_event, _state, ctx) => ctx.complete()
  )
  // Only asks. The order knows whether it can still be cancelled.
  .when(messages.PaymentTimedOut, async ({ orderId }, _state, ctx) => {
    await ctx.send(messages.CancelOrder({ orderId, reason: 'Not paid' }))
  })
  .when(messages.OrderPaid, byOrderId, async ({ orderId }, _state, ctx) => {
    await ctx.send(messages.ShipOrder({ orderId }))
    return ctx.complete()
  })
// #endregion workflow
