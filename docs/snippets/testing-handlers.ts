import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { deepStrictEqual } from 'node:assert'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { ReserveRoom, RoomReserved } from './messages/reserve-room.js'

// Works in any test runner. The context records what the handler
// sends and publishes, and sends nothing
const ctx = handlerContext()

await reserveRoomHandler.messageHandler(
  ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }),
  // Empty attributes and sticky attributes
  messageAttributes(),
  ctx
)

deepStrictEqual(ctx.published, [
  {
    message: RoomReserved({ roomId: 'room-1', bookingId: 'booking-1' }),
    options: {}
  }
])
