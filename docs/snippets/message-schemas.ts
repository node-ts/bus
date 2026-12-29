import {
  Bus,
  handlerContext,
  handlerFor,
  receivedMessage
} from '@node-ts/bus-core'
import {
  defineCommand,
  defineEvent,
  messageAttributes,
  MessageOf
} from '@node-ts/bus-messages'
import * as v from 'valibot'
import { z } from 'zod'

// #region zod
export const PlaceOrder = defineCommand('my-app/orders/place-order')(
  z.object({
    orderId: z.string(),
    quantity: z.number().int().positive().default(1),
    placedAt: z.iso.datetime().transform(text => new Date(text))
  })
)
export type PlaceOrder = MessageOf<typeof PlaceOrder>
// #endregion zod

// #region valibot
export const OrderAccepted = defineEvent('my-app/orders/order-accepted', {
  version: 1
})(
  v.object({
    orderId: v.string(),
    placedAt: v.pipe(
      v.string(),
      v.isoTimestamp(),
      v.transform(text => new Date(text))
    )
  })
)
export type OrderAccepted = MessageOf<typeof OrderAccepted>
// #endregion valibot

// #region handle
export const placeOrderHandler = handlerFor(
  PlaceOrder,
  async ({ orderId, placedAt }, _attributes, ctx) => {
    // placedAt is a Date here, and is sent as the ISO string that OrderAccepted takes
    await ctx.publish(
      OrderAccepted({ orderId, placedAt: placedAt.toISOString() })
    )
  }
)
// #endregion handle

// #region send
const bus = Bus.configure().withHandler(placeOrderHandler).build()
await bus.initialize()
await bus.start()

// quantity has a default, and placedAt is the string the schema takes
await bus.send(
  PlaceOrder({ orderId: 'order-1', placedAt: '2026-01-01T00:00:00Z' })
)
// #endregion send

// #region test
export const testPlaceOrder = async () => {
  const order = receivedMessage(PlaceOrder, {
    orderId: 'order-1',
    placedAt: '2026-01-01T00:00:00Z'
  })
  const ctx = handlerContext()

  await placeOrderHandler.messageHandler(order, messageAttributes(), ctx)

  // [{ orderId: 'order-1', placedAt: '2026-01-01T00:00:00.000Z', ... }]
  return ctx.publishedOf(OrderAccepted).map(({ message }) => message)
}
// #endregion test

// #region issues
export const issuesOf = async (body: string) => {
  const { $name, $version, ...fields } = JSON.parse(body)
  const result = await PlaceOrder.schema['~standard'].validate(fields)
  return { $name, $version, issues: result.issues ?? [] }
}
// #endregion issues
