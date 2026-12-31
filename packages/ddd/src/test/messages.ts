import { defineCommand, defineEvent } from '@node-ts/bus-messages'

export const PayOrder = defineCommand('@node-ts/ddd/pay-order')<{
  orderId: string
}>()
export const CancelOrder = defineCommand('@node-ts/ddd/cancel-order')<{
  orderId: string
}>()
export const ChangeNote = defineCommand('@node-ts/ddd/change-note')<{
  orderId: string
  note: string
}>()
/** Has its handler do what a test says */
export const RunWork = defineCommand('@node-ts/ddd/run-work')<{
  orderId: string
}>()

export const OrderPlaced = defineEvent('@node-ts/ddd/order-placed')<{
  orderId: string
  numLines: number
}>()
export const OrderPaid = defineEvent('@node-ts/ddd/order-paid')<{
  orderId: string
}>()
export const OrderCancelled = defineEvent('@node-ts/ddd/order-cancelled')<{
  orderId: string
}>()
