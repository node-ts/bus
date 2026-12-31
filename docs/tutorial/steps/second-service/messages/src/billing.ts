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
