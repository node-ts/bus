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
    new PlaceOrder('order-1', 'a kettle', 4_500),
    messageAttributes(),
    ctx
  )

  assert.deepEqual(
    ctx.published.map(({ message }) => message),
    [new OrderPlaced('order-1', 'a kettle', 4_500)]
  )
})
