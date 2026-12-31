// The messages of the fulfilment workflow used in the workflow guides
import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

/**
 * A customer bought an item from the store
 */
export const ItemPurchased = defineEvent('my-app/store/item-purchased')<{
  itemId: string
  customerId: string
}>()
export type ItemPurchased = MessageOf<typeof ItemPurchased>

/**
 * Ship an item to a customer
 */
export const ShipItem = defineCommand('my-app/shipping/ship-item')<{
  itemId: string
  customerId: string
}>()
export type ShipItem = MessageOf<typeof ShipItem>

/**
 * An item was shipped to a customer
 */
export const ItemShipped = defineEvent('my-app/shipping/item-shipped')<{
  itemId: string
  shippedAt: Date
}>()
export type ItemShipped = MessageOf<typeof ItemShipped>

/**
 * Email a customer the receipt for an item
 */
export const EmailReceipt = defineCommand('my-app/email/email-receipt')<{
  itemId: string
  customerId: string
}>()

/**
 * The receipt for an item was emailed to its customer
 */
export const ReceiptEmailed = defineEvent('my-app/email/receipt-emailed')<{
  itemId: string
}>()
