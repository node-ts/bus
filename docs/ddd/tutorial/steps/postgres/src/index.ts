import { randomUUID } from 'node:crypto'
import { orders } from './order-repository.js'
import { Order } from './order.js'
import { inTransaction, pool } from './postgres.js'

const orderId = randomUUID()
const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]

// What a web shop does when a customer orders
await inTransaction(client =>
  orders.add(client, Order.place({ id: orderId, lines }))
)

// And when they change their mind
const { state, events } = await inTransaction(client =>
  orders.change(client, orderId, order =>
    order.cancel({ reason: 'Too expensive' })
  )
)
console.log(`The order is ${state.status}`, events)

await pool.end()
