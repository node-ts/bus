import { busConfiguration } from './bus.js'

const bus = busConfiguration().build()
await bus.initialize()
await bus.start()
console.log('Waiting for messages. Press Ctrl+C to stop.')
