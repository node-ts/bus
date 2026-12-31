import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

// #region events
export const OrderPlaced = defineEvent('shop/order-placed')<{
  orderId: string
  total: number
}>()
export const OrderPaid = defineEvent('shop/order-paid')<{ orderId: string }>()
export const OrderCancelled = defineEvent('shop/order-cancelled')<{
  orderId: string
}>()
export const RefundDue = defineEvent('shop/refund-due')<{
  orderId: string
  amount: number
}>()
// #endregion events

// #region commands
export const CancelOrder = defineCommand('shop/cancel-order')<{
  orderId: string
  reason: string
}>()
/** What a class handler gets */
export type CancelOrder = MessageOf<typeof CancelOrder>
// #endregion commands

// From the service that takes payments
export const PaymentReceived = defineEvent('shop/payment-received')<{
  orderId: string
}>()

// Those of the workflow
export const RequestPayment = defineCommand('shop/request-payment')<{
  orderId: string
  amount: number
}>()
export const PaymentTimedOut = defineCommand('shop/payment-timed-out')<{
  orderId: string
}>()
export const ShipOrder = defineCommand('shop/ship-order')<{ orderId: string }>()
