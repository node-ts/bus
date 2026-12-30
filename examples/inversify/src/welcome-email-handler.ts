import type { Handler } from '@node-ts/bus-core'
import { injectable } from 'inversify'
import { RoomReserved } from './messages.js'
import { RoomCalendar } from './room-calendar.js'

/**
 * Gets the same calendar as the handler that reserved the room
 */
@injectable()
export class WelcomeEmailHandler implements Handler<RoomReserved> {
  constructor(private readonly calendar: RoomCalendar) {}

  get messageType() {
    return RoomReserved
  }

  handle({ roomId }: RoomReserved): void {
    console.log(`Welcoming ${this.calendar.bookingOf(roomId)} to ${roomId}`)
  }
}
