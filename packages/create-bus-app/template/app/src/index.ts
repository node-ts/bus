import { randomUUID } from 'node:crypto'
import { busConfiguration } from './bus.js'
import { ReserveRoom } from './messages.js'

const bus = busConfiguration().build()
await bus.initialize()
await bus.start()
console.log('Waiting for messages. Press Ctrl+C to stop.')

// Gives you something to watch. Remove it once something else sends the service its commands.
await bus.send(new ReserveRoom('room-1', randomUUID()))
