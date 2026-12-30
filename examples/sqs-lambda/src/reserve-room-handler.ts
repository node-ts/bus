import { handlerFor } from '@node-ts/bus-core'
import { ReserveRoom, RoomReserved } from './messages.js'

export const reserveRoomHandler = handlerFor(
  ReserveRoom,
  async ({ roomId, bookingId }, _attributes, ctx) => {
    console.log(`Reserved ${roomId} for ${bookingId}`)
    await ctx.publish(new RoomReserved(roomId, bookingId))
  }
)
