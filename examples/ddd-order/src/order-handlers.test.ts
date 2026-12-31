import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { inMemoryStore } from '@node-ts/ddd'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as messages from './messages.js'
import { cancelOrderHandler } from './order-handlers.js'
import { orderRepository } from './order-repository.js'
import { Order } from './order.js'

const newOrder = () =>
  Order.place({
    id: 'order-1',
    lines: [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
  })

/** Has the handler cancel an order, and returns what it publishes */
const cancel = async (order: Order) => {
  const store = inMemoryStore(order.state)
  const handler = cancelOrderHandler(orderRepository(store))
  // Records what the handler publishes. This store needs no real transaction.
  const ctx = handlerContext({ transaction: {} })
  await handler.messageHandler(
    messages.CancelOrder({ orderId: 'order-1', reason: 'Too expensive' }),
    messageAttributes(),
    ctx
  )
  return ctx.published.map(({ message }) => message)
}

test('others hear that an order is cancelled', async () => {
  assert.deepEqual(await cancel(newOrder()), [
    messages.OrderCancelled({ orderId: 'order-1' })
  ])
})

test('others hear that a paid order goes ahead', async () => {
  const order = newOrder()
  order.pay()
  assert.deepEqual(await cancel(order), [
    messages.CancellationRefused({ orderId: 'order-1' })
  ])
})
