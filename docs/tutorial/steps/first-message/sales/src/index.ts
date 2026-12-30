import { PlaceOrder } from '@shop/messages'
import { busConfiguration } from './bus.js'

const bus = busConfiguration().build()
await bus.initialize()
await bus.start()
console.log('Waiting for messages. Press Ctrl+C to stop.')

await bus.send(new PlaceOrder('order-1', 'a kettle', 4_500))
