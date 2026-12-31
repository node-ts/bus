import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

// #region events
export const OrderPlaced = defineEvent('sales/order-placed')<{
  orderId: string
  total: number
}>()
export const OrderPaid = defineEvent('sales/order-paid')<{ orderId: string }>()
export const OrderCancelled = defineEvent('sales/order-cancelled')<{
  orderId: string
}>()
export const CancellationRefused = defineEvent('sales/cancellation-refused')<{
  orderId: string
}>()
export const RefundDue = defineEvent('sales/refund-due')<{
  orderId: string
  amount: number
}>()
// #endregion events

// #region commands
export const CancelOrder = defineCommand('sales/cancel-order')<{
  orderId: string
  reason: string
}>()
/** What a class handler gets */
export type CancelOrder = MessageOf<typeof CancelOrder>
// #endregion commands

/** The workflow sends it to itself */
export const PaymentTimedOut = defineCommand('sales/payment-timed-out')<{
  orderId: string
}>()

// Those of the other services

export const RequestPayment = defineCommand('billing/request-payment')<{
  orderId: string
  amount: number
}>()
export const PaymentReceived = defineEvent('billing/payment-received')<{
  orderId: string
}>()
export const ShipOrder = defineCommand('shipping/ship-order')<{
  orderId: string
}>()
