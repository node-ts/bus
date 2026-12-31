import { defineCommand, defineEvent } from '@node-ts/bus-messages'

/**
 * Asks Billing to charge the customer for an order
 */
export const RequestPayment = defineCommand('billing/request-payment')<{
  orderId: string
  amount: number
}>()

/**
 * The customer paid for an order
 */
export const PaymentReceived = defineEvent('billing/payment-received')<{
  orderId: string
}>()

/**
 * Asks Billing to give the customer their money back
 */
export const RefundPayment = defineCommand('billing/refund-payment')<{
  orderId: string
  amount: number
}>()
