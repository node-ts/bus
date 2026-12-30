import { handlerFor } from '@node-ts/bus-core'
import { OrderCancelled, OrderShipped, PaymentReceived } from '@shop/messages'

// What Sales hears about its orders from the other services. A real one would save it, and tell the customer.

export const paymentReceivedHandler = handlerFor(
  PaymentReceived,
  ({ orderId }) => console.log(`${orderId} is paid`)
)

export const orderShippedHandler = handlerFor(OrderShipped, ({ orderId }) =>
  console.log(`${orderId} is on its way`)
)

export const orderCancelledHandler = handlerFor(OrderCancelled, ({ orderId }) =>
  console.log(`${orderId} is cancelled`)
)
