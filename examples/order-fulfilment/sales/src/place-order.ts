import { PlaceOrder } from '@shop/messages'
import { randomUUID } from 'node:crypto'
import { busConfiguration } from './bus.js'

// `npm run order` runs this next to the service, which handles the command. It never calls start(), so it only sends.
const bus = busConfiguration().build()
await bus.initialize()
const orderId = `order-${randomUUID().slice(0, 8)}`
await bus.send(PlaceOrder({ orderId, item: 'a kettle', amount: 4_500 }))
console.log(`Asked Sales for ${orderId}`)
await bus.dispose()
