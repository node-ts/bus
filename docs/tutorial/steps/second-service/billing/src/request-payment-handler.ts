import { handlerFor } from '@node-ts/bus-core'
import { PaymentReceived, RequestPayment } from '@shop/messages'

export const requestPaymentHandler = handlerFor(
  RequestPayment,
  async ({ orderId, amount }, _attributes, ctx) => {
    console.log(`Charged ${amount} cents for ${orderId}`)
    await ctx.publish(new PaymentReceived(orderId))
  }
)
