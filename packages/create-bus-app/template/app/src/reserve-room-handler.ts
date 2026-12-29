import { handlerFor } from '@node-ts/bus-core'
import { ReserveRoom, RoomReserved } from './messages.js'

export const reserveRoomHandler = handlerFor(
  ReserveRoom,
  async ({ roomId, bookingId }, _attributes, ctx) => {
    console.log(`Reserved ${roomId} for booking ${bookingId}`)
    // Only published if the handler succeeds. If it throws, the bus tries the command again later.
    await ctx.publish(new RoomReserved(roomId, bookingId))
  }
)
