import { handlerFor } from '@node-ts/bus-core'
import { ReserveRoom, RoomReserved } from '../messages/reserve-room.js'
import { reservationService } from '../services/reservation-service.js'

export const reserveRoomHandler = handlerFor(
  ReserveRoom,
  async (command, _attributes, ctx) => {
    await reservationService.reserveRoom(command.roomId, command.bookingId)
    // Published once the handler resolves, and dropped if it throws
    await ctx.publish(
      RoomReserved({ roomId: command.roomId, bookingId: command.bookingId })
    )
  }
)
