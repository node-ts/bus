// The messages of the guides to timeouts, compensation and idempotent handlers
import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

/**
 * A customer placed an order, which is shipped once it's paid for
 */
export const OrderPlaced = defineEvent('my-app/orders/order-placed')<{
  orderId: string
  amount: number
}>()
export type OrderPlaced = MessageOf<typeof OrderPlaced>

/**
 * Charge a customer for an order
 */
export const RequestPayment = defineCommand('my-app/payments/request-payment')<{
  orderId: string
  amount: number
}>()

/**
 * Give a customer their money back
 */
export const RefundPayment = defineCommand('my-app/payments/refund-payment')<{
  orderId: string
  amount: number
}>()

/**
 * A customer paid for an order
 */
export const PaymentReceived = defineEvent('my-app/payments/payment-received')<{
  orderId: string
}>()
export type PaymentReceived = MessageOf<typeof PaymentReceived>

/**
 * The timeout: the time to pay for an order has run out
 */
export const PaymentTimedOut = defineCommand(
  'my-app/orders/payment-timed-out'
)<{ orderId: string }>()
export type PaymentTimedOut = MessageOf<typeof PaymentTimedOut>

/**
 * Ship an order that's been paid for
 */
export const ShipOrder = defineCommand('my-app/shipping/ship-order')<{
  orderId: string
}>()

/**
 * An order was shipped
 */
export const OrderShipped = defineEvent('my-app/shipping/order-shipped')<{
  orderId: string
}>()

/**
 * Cancel an order that wasn't paid for in time
 */
export const CancelOrder = defineCommand('my-app/orders/cancel-order')<{
  orderId: string
}>()
