import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { inMemoryStore } from '@node-ts/ddd'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cancelOrderHandler } from './cancel-order-handler.js'
import { CancelOrder, OrderCancelled } from './messages.js'
import { orderRepository } from './order-repository.js'
import { Order } from './order.js'

test('others hear that an order is cancelled', async () => {
  const { state } = Order.place('order-1', [
    { sku: 'kettle', quantity: 2, unitPrice: 4_500 }
  ])
  const handler = cancelOrderHandler(orderRepository(inMemoryStore(state)))
  // Records what the handler publishes. This store needs no real transaction.
  const ctx = handlerContext({ transaction: {} })

  await handler.messageHandler(
    CancelOrder({ orderId: 'order-1', reason: 'Too expensive' }),
    messageAttributes(),
    ctx
  )

  assert.deepEqual(
    ctx.published.map(({ message }) => message),
    [OrderCancelled({ orderId: 'order-1' })]
  )
})
