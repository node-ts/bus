import { defineCommand, defineEvent } from '@node-ts/bus-messages'

export const CancelOrder = defineCommand('shop/cancel-order')<{
  orderId: string
  reason: string
}>()

export const OrderPlaced = defineEvent('shop/order-placed')<{
  orderId: string
  total: number
}>()

export const OrderCancelled = defineEvent('shop/order-cancelled')<{
  orderId: string
}>()
