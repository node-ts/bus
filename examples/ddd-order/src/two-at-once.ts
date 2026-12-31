import { postgresTransaction } from '@node-ts/bus-postgres'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { bus, orders } from './bus.js'
import * as messages from './messages.js'
import { Order } from './order.js'

await bus.initialize()
await bus.start()
console.log('Waiting for messages. Press Ctrl+C to stop.')

const orderId = randomUUID()
await bus.transaction(async ctx => {
  const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
  await orders.add(ctx, Order.place({ id: orderId, lines }))
})

// Keeps others from saving the order for 5 seconds. They can still load it.
const lock = bus.transaction(async ctx => {
  await postgresTransaction(ctx).query(
    'select 1 from orders where id = $1 for update',
    [orderId]
  )
  await sleep(5_000)
})

// So both handlers load an order that nobody has paid for, and then wait to save it. The payment is first in line.
await sleep(500)
await bus.publish(messages.PaymentReceived({ orderId }))
await sleep(1_000)
await bus.send(messages.CancelOrder({ orderId, reason: 'Too expensive' }))
await lock
