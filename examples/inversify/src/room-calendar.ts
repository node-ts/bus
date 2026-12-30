import { injectable } from 'inversify'

/**
 * Knows which rooms are taken. One is shared by every message, so it's a singleton.
 */
@injectable()
export class RoomCalendar {
  private readonly bookings = new Map<string, string>()

  reserve(roomId: string, bookingId: string): void {
    this.bookings.set(roomId, bookingId)
  }

  bookingOf(roomId: string): string | undefined {
    return this.bookings.get(roomId)
  }
}
