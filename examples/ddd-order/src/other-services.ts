import { handlerFor } from '@node-ts/bus-core'
import * as messages from './messages.js'

// These stand in for two other services: one that emails the customer, and Billing. They only know the messages, and nothing
// of the Order class.

export const orderPlacedHandler = handlerFor(
  messages.OrderPlaced,
  async ({ orderId, total }) => {
    console.log(`Email: thanks for order ${orderId}, that's ${total} cents`)
  }
)

export const orderCancelledHandler = handlerFor(
  messages.OrderCancelled,
  async ({ orderId }) => {
    console.log(`Email: order ${orderId} is cancelled`)
  }
)

export const cancellationRefusedHandler = handlerFor(
  messages.CancellationRefused,
  async ({ orderId }) => {
    console.log(`Email: order ${orderId} is paid for, so it goes ahead`)
  }
)

export const refundDueHandler = handlerFor(
  messages.RefundDue,
  async ({ orderId, amount }) => {
    console.log(`Billing: ${amount} cents go back for order ${orderId}`)
  }
)
