import { Bus, handlerFor } from '@node-ts/bus-core'
import { ItemPurchased, ItemShipped, ShipItem } from './messages/index.js'
import { courier } from './services/index.js'

const bus = Bus.configure().build()

// #region send-and-publish
// An event: the store says what happened, and doesn't know who listens
await bus.publish(new ItemPurchased('item-1', 'customer-1'))

// A command: fulfilment asks shipping to do something
await bus.send(new ShipItem('item-1', 'customer-1'))
// #endregion send-and-publish

// #region idempotent-handler
export const shipItemHandler = handlerFor(
  ShipItem,
  async ({ itemId, customerId }, { messageId }, ctx) => {
    // The messageId is the same each time this message is delivered, and the
    // courier books one parcel for each reference
    await courier.bookParcel({ reference: messageId, itemId, customerId })
    await ctx.publish(new ItemShipped(itemId, new Date()))
  }
)
// #endregion idempotent-handler
