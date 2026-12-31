import { handlerFor } from '@node-ts/bus-core'
import {
  EmailReceipt,
  ItemShipped,
  ReceiptEmailed,
  ShipItem
} from '../messages/index.js'
import { shippingService } from '../services/index.js'

// The ShipItem command's sticky attributes, including the workflow id, are
// copied to the ItemShipped event it publishes
export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, _attributes, ctx) => {
    await shippingService.ship(itemId, customerId)
    await ctx.publish(ItemShipped({ itemId, shippedAt: new Date() }))
  }
)

export const emailReceiptHandler = handlerFor(
  EmailReceipt,
  async ({ itemId }, _attributes, ctx) => {
    // ...send the email
    await ctx.publish(ReceiptEmailed({ itemId }))
  }
)
