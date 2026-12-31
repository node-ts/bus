import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

/**
 * Asks for a room to be reserved. Commands say what to do, and one service handles them.
 * Messages are routed by their name, so keep it once other services use it.
 */
export const ReserveRoom = defineCommand('my-service/reserve-room')<{
  roomId: string
  bookingId: string
}>()
export type ReserveRoom = MessageOf<typeof ReserveRoom>

/**
 * A room was reserved. Events say what happened, and any number of services handle them.
 */
export const RoomReserved = defineEvent('my-service/room-reserved')<{
  roomId: string
  bookingId: string
}>()
export type RoomReserved = MessageOf<typeof RoomReserved>

/**
 * The timeout that the reservation workflow sends itself
 */
export const HoldExpired = defineCommand('my-service/hold-expired')()
