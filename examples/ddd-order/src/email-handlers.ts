import { handlerFor } from '@node-ts/bus-core'
import { OrderCancelled, OrderPlaced } from './messages.js'

// These stand in for another service. They only know the messages, and nothing of the Order class.

export const orderPlacedHandler = handlerFor(
  OrderPlaced,
  async ({ orderId, total }) => {
    console.log(`Email: thanks for order ${orderId}, that's ${total} cents`)
  }
)

export const orderCancelledHandler = handlerFor(
  OrderCancelled,
  async ({ orderId }) => {
    console.log(`Email: order ${orderId} is cancelled`)
  }
)
