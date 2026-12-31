import { PlaceOrder } from '@shop/messages'
import { busConfiguration } from './bus.js'

const bus = busConfiguration().build()
await bus.initialize()
await bus.start()
console.log('Waiting for messages. Press Ctrl+C to stop.')

await bus.send(
  PlaceOrder({ orderId: 'order-1', item: 'a kettle', amount: 4_500 })
)
