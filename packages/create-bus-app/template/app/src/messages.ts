import { Command, Event } from '@node-ts/bus-messages'

/**
 * Asks for a room to be reserved. Commands say what to do, and one service handles them.
 */
export class ReserveRoom extends Command {
  // Messages are routed by their name, so keep it once other services use it
  static readonly NAME = 'my-service/reserve-room'
  readonly $name = ReserveRoom.NAME
  $version = 0

  constructor(
    readonly roomId: string,
    readonly bookingId: string
  ) {
    super()
  }
}

/**
 * A room was reserved. Events say what happened, and any number of services handle them.
 */
export class RoomReserved extends Event {
  static readonly NAME = 'my-service/room-reserved'
  readonly $name = RoomReserved.NAME
  $version = 0

  constructor(
    readonly roomId: string,
    readonly bookingId: string
  ) {
    super()
  }
}

/**
 * The timeout that the reservation workflow sends itself
 */
export class HoldExpired extends Command {
  static readonly NAME = 'my-service/hold-expired'
  readonly $name = HoldExpired.NAME
  $version = 0
}
