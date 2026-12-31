import { randomUUID } from 'node:crypto'
import { bus, orders } from './bus.js'
import * as messages from './messages.js'
import { Order } from './order.js'

await bus.initialize()
await bus.start()
console.log('Waiting for messages. Press Ctrl+C to stop.')

// What a web shop does when a customer orders. Outside a handler, bus.transaction() gives the context.
const orderId = randomUUID()
await bus.transaction(async ctx => {
  const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
  await orders.add(ctx, Order.place({ id: orderId, lines }))
})

// And when they change their mind
await bus.send(messages.CancelOrder({ orderId, reason: 'Too expensive' }))
