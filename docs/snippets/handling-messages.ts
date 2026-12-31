import { Bus } from '@node-ts/bus-core'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { ReserveRoom } from './messages/reserve-room.js'

const bus = Bus.configure().withHandler(reserveRoomHandler).build()

await bus.initialize()
// Start the bus to begin handling messages
await bus.start()

await bus.send(
  ReserveRoom({
    roomId: '63a65cf0-d239-4b83-96da-f33f013db23a',
    bookingId: '12b85a56-e929-47a8-9ac3-e87739d5d215'
  })
)
