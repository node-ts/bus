// The messages of the request/reply guide
import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

/**
 * A customer submitted an order, which needs a credit check before it's
 * accepted
 */
export const OrderSubmitted = defineEvent('my-app/orders/order-submitted')<{
  orderId: string
  customerId: string
  amount: number
}>()
export type OrderSubmitted = MessageOf<typeof OrderSubmitted>

/**
 * The request: check that a customer has the credit for an amount
 */
export const CheckCredit = defineCommand('my-app/credit/check-credit')<{
  orderId: string
  customerId: string
  amount: number
}>()
export type CheckCredit = MessageOf<typeof CheckCredit>

/**
 * The timeout: the credit check took too long to answer
 */
export const CreditCheckTimedOut = defineCommand(
  'my-app/orders/credit-check-timed-out'
)()

/**
 * The reply: the result of a credit check
 */
export const CreditChecked = defineEvent('my-app/credit/credit-checked')<{
  orderId: string
  approved: boolean
}>()
export type CreditChecked = MessageOf<typeof CreditChecked>
