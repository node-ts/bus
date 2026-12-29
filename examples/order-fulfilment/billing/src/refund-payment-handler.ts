import { handlerFor } from '@node-ts/bus-core'
import { RefundPayment } from '@shop/messages'
import { paymentProvider } from './payment-provider.js'

export const refundPaymentHandler = handlerFor(
  RefundPayment,
  ({ orderId, amount }) => paymentProvider.refund(orderId, amount)
)
