import { handlerFor } from '@node-ts/bus-core'
import { PaymentReceived } from '@shop/messages'

// What Sales hears about its orders from the other services. A real one would save it, and tell the customer.

export const paymentReceivedHandler = handlerFor(
  PaymentReceived,
  ({ orderId }) => console.log(`${orderId} is paid`)
)
