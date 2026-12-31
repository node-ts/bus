import { handlerFor } from '@node-ts/bus-core'
import { OrderPlaced, PlaceOrder } from '@shop/messages'

export const placeOrderHandler = handlerFor(
  PlaceOrder,
  async ({ orderId, item, amount }, _attributes, ctx) => {
    console.log(`Placed ${orderId} for ${item}`)
    // Only published if the handler succeeds. If it throws, the bus tries the command again later.
    await ctx.publish(OrderPlaced({ orderId, item, amount }))
  }
)
