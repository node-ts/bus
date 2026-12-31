import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

export const ReserveRoom = defineCommand('reservations/reserve-room')<{
  roomId: string
  bookingId: string
}>()
export type ReserveRoom = MessageOf<typeof ReserveRoom>

export const RoomReserved = defineEvent('reservations/room-reserved')<{
  roomId: string
  bookingId: string
}>()
export type RoomReserved = MessageOf<typeof RoomReserved>
