import { Injectable, Logger } from '@nestjs/common'
import type { Handler, HandlerContext } from '@node-ts/bus-core'
import type { MessageAttributes } from '@node-ts/bus-messages'
import { BusHandler } from '@node-ts/bus-nestjs'
import { ReserveRoom, RoomReserved } from '../messages.js'

@BusHandler()
@Injectable()
export class ReserveRoomHandler implements Handler<ReserveRoom> {
  private readonly logger = new Logger(ReserveRoomHandler.name)

  get messageType() {
    return ReserveRoom
  }

  async handle(
    { roomId, bookingId }: ReserveRoom,
    _attributes: MessageAttributes,
    ctx: HandlerContext
  ) {
    this.logger.log(`Reserved ${roomId} for booking ${bookingId}`)
    // Only published if the handler succeeds. If it throws, the bus tries the command again later.
    await ctx.publish(new RoomReserved(roomId, bookingId))
  }
}
