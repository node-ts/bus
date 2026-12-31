import type { Handler, HandlerContext } from '@node-ts/bus-core'
import type { MessageAttributes } from '@node-ts/bus-messages'
import { injectable } from 'inversify'
import { ReserveRoom, RoomReserved } from './messages.js'
import { RoomCalendar } from './room-calendar.js'

/**
 * The container makes one for each message, and gives it its calendar
 */
@injectable()
export class ReserveRoomHandler implements Handler<ReserveRoom> {
  constructor(private readonly calendar: RoomCalendar) {}

  get messageType() {
    return ReserveRoom
  }

  async handle(
    { roomId, bookingId }: ReserveRoom,
    _attributes: MessageAttributes,
    ctx: HandlerContext
  ): Promise<void> {
    this.calendar.reserve(roomId, bookingId)
    await ctx.publish(RoomReserved({ roomId, bookingId }))
  }
}
