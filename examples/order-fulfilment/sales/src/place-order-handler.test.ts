import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { OrderPlaced, PlaceOrder } from '@shop/messages'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { placeOrderHandler } from './place-order-handler.js'

test('publishes that the order is placed', async () => {
  // Records what the handler sends, instead of sending it
  const ctx = handlerContext()

  await placeOrderHandler.messageHandler(
    PlaceOrder({ orderId: 'order-1', item: 'a kettle', amount: 4_500 }),
    messageAttributes(),
    ctx
  )

  assert.deepEqual(
    ctx.published.map(({ message }) => message),
    [OrderPlaced({ orderId: 'order-1', item: 'a kettle', amount: 4_500 })]
  )
})
