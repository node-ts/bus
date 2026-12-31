import { handlerFor } from '@node-ts/bus-core'
import { OrderPlaced, PlaceOrder, RequestPayment } from '@shop/messages'

export const placeOrderHandler = handlerFor(
  PlaceOrder,
  async ({ orderId, item, amount }, _attributes, ctx) => {
    console.log(`Placed ${orderId} for ${item}`)
    // Only sent if the handler succeeds. If it throws, the bus tries the command again later.
    await ctx.publish(OrderPlaced({ orderId, item, amount }))
    await ctx.send(RequestPayment({ orderId, amount }))
  }
)
