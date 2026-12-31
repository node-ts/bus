import { defineEvent } from '@node-ts/bus-messages'

/**
 * An order is on its way to the customer
 */
export const OrderShipped = defineEvent('shipping/order-shipped')<{
  orderId: string
}>()

/**
 * An order won't be shipped, since it wasn't paid for in time
 */
export const OrderCancelled = defineEvent('shipping/order-cancelled')<{
  orderId: string
}>()
