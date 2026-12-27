import { Command, Event } from '@node-ts/bus-messages'

export class ReserveRoom extends Command {
  static readonly NAME = 'reservations/reserve-room'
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
  static readonly NAME = 'reservations/room-reserved'
  readonly $name = RoomReserved.NAME
  $version = 0

  constructor(
    readonly roomId: string,
    readonly bookingId: string
  ) {
    super()
  }
}
