import { handlerFor } from '@node-ts/bus-core'
import { PaymentReceived, RequestPayment } from '@shop/messages'
import { paymentProvider } from './payment-provider.js'

export const requestPaymentHandler = handlerFor(
  RequestPayment,
  async ({ orderId, amount }, _attributes, ctx) => {
    await paymentProvider.charge(orderId, amount)
    await ctx.publish(new PaymentReceived(orderId))
  }
)
