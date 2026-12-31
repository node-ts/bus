import { randomUUID } from 'node:crypto'
import { busConfiguration } from './bus.js'
import { ReserveRoom } from './messages.js'

const bus = busConfiguration().build()
await bus.initialize()
const bookingId = `booking-${randomUUID().slice(0, 8)}`
await bus.send(ReserveRoom({ roomId: 'room-1', bookingId }))
console.log(`Asked for room-1 for ${bookingId}`)
await bus.dispose()
