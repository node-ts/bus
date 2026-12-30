import { Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common'
import { BusInstance } from '@node-ts/bus-core'
import { randomUUID } from 'node:crypto'
import { ReserveRoom } from '../messages.js'

@Controller('rooms/:roomId/reservations')
export class ReservationsController {
  constructor(private readonly bus: BusInstance) {}

  // It answers once the command is sent, before the room is reserved
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async reserveRoom(@Param('roomId') roomId: string) {
    const bookingId = randomUUID()
    await this.bus.send(new ReserveRoom(roomId, bookingId))
    return { bookingId }
  }
}
