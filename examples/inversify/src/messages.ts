import { Command, Event } from '@node-ts/bus-messages'

export class ReserveRoom extends Command {
  static readonly NAME = 'hotel/reserve-room'
  readonly $name = ReserveRoom.NAME
  $version = 0

  constructor(
    readonly roomId: string,
    readonly bookingId: string
  ) {
    super()
  }
}

export class RoomReserved extends Event {
  static readonly NAME = 'hotel/room-reserved'
  readonly $name = RoomReserved.NAME
  $version = 0

  constructor(
    readonly roomId: string,
    readonly bookingId: string
  ) {
    super()
  }
}
