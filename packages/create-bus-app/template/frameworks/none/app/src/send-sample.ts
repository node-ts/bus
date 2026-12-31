import { randomUUID } from 'node:crypto'
import { busConfiguration } from './bus.js'
import { ReserveRoom } from './messages.js'

// `npm run send` runs this next to the service, which handles the command. It never calls start(), so it only sends.
const bus = busConfiguration().build()
await bus.initialize()
await bus.send(ReserveRoom({ roomId: 'room-1', bookingId: randomUUID() }))
console.log('Asked for room-1 to be reserved')
await bus.dispose()
