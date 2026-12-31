import { defineCommand, defineEvent } from '@node-ts/bus-messages'

export const CancelOrder = defineCommand('sales/cancel-order')<{
  orderId: string
  reason: string
}>()

export const OrderPlaced = defineEvent('sales/order-placed')<{
  orderId: string
  total: number
}>()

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

// From Billing, the service that takes payments
export const PaymentReceived = defineEvent('billing/payment-received')<{
  orderId: string
}>()
