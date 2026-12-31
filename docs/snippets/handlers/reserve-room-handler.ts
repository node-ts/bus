import { handlerFor } from '@node-ts/bus-core'
import { ReserveRoom, RoomReserved } from '../messages/reserve-room.js'
import { reservationService } from '../services/reservation-service.js'

export const reserveRoomHandler = handlerFor(
  ReserveRoom,
  async ({ roomId, bookingId }, _attributes, ctx) => {
    await reservationService.reserveRoom(roomId, bookingId)
    // Published once the handler resolves, and dropped if it throws
    await ctx.publish(RoomReserved({ roomId, bookingId }))
  }
)
