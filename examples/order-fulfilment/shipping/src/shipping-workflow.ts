import { defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import {
  OrderCancelled,
  OrderPlaced,
  OrderShipped,
  PaymentReceived,
  RefundPayment,
  RequestPayment
} from '@shop/messages'
import { PaymentOverdue } from './payment-overdue.js'

/**
 * How long the goods are set aside for. It's short so that you can watch it run out.
 */
export const PAYMENT_DUE_MS = 20_000

/**
 * What the workflow remembers about each order
 */
export class OrderState extends WorkflowState {
  static readonly NAME = 'shipping/order-state'
  readonly $name = OrderState.NAME

  orderId!: string
  item!: string
  amount!: number
  status!: 'awaiting-payment' | 'shipped' | 'cancelled' | 'refunded'
}

/**
 * Follows an order from when it's placed until it's shipped, or cancelled
 */
export const shippingWorkflow = defineWorkflow(OrderState)
  .startedBy(OrderPlaced, async ({ orderId, item, amount }, _state, ctx) => {
    console.log(`Set ${item} aside for ${orderId}`)
    await ctx.send(new RequestPayment(orderId, amount))
    // The timeout, which comes back to this order only
    await ctx.send(new PaymentOverdue(), { deliverAfter: PAYMENT_DUE_MS })
    return { orderId, item, amount, status: 'awaiting-payment' as const }
  })
  .when(
    PaymentReceived,
    async (_event, { orderId, item, amount, status }, ctx) => {
      if (status === 'cancelled') {
        console.log(`${orderId} was paid too late, so it needs a refund`)
        await ctx.send(new RefundPayment(orderId, amount))
        return ctx.complete({ status: 'refunded' })
      }
      console.log(`Shipped ${item} for ${orderId}`)
      await ctx.publish(new OrderShipped(orderId))
      return ctx.complete({ status: 'shipped' })
    }
  )
  // An order that was shipped is complete, so its timeout is ignored
  .when(PaymentOverdue, async (_timeout, { orderId, item }, ctx) => {
    console.log(`Put ${item} back, since ${orderId} wasn't paid in time`)
    await ctx.publish(new OrderCancelled(orderId))
    // Not complete yet, since the payment can still arrive
    return { status: 'cancelled' as const }
  })
