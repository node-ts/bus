import { defineCommand, defineEvent } from '@node-ts/bus-messages'

/**
 * Asks Sales to take an order
 */
export const PlaceOrder = defineCommand('sales/place-order')<{
  orderId: string
  item: string
  /** What it costs, in cents */
  amount: number
}>()

/**
 * Sales took an order
 */
export const OrderPlaced = defineEvent('sales/order-placed')<{
  orderId: string
  item: string
  amount: number
}>()
