import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { orders } from './order-repository.js'
import { Order } from './order.js'
import { inTransaction, pool } from './postgres.js'

const orderId = randomUUID()
const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
await inTransaction(client =>
  orders.add(client, Order.place({ id: orderId, lines }))
)

const cancel = async () => {
  try {
    const { state, events } = await inTransaction(client =>
      orders.change(client, orderId, order =>
        order.cancel({ reason: 'Too expensive' })
      )
    )
    console.log(`The order is ${state.status}`, events)
  } catch (error) {
    console.log(`Not cancelled: ${(error as Error).message}`)
  }
}

let cancelling: Promise<void> | undefined
await inTransaction(async client => {
  await orders.change(client, orderId, order => order.pay())
  // Starts before the payment is committed, so it loads an order that nobody has paid for, and waits to save it
  cancelling = cancel()
  await sleep(1_000)
})
await cancelling

// Once more, with the order as it is by now
await cancel()

await pool.end()
