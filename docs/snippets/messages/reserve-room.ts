import { defineCommand, defineEvent } from '@node-ts/bus-messages'

export const ReserveRoom = defineCommand('reservations/reserve-room')<{
  roomId: string
  bookingId: string
}>()

export const RoomReserved = defineEvent('reservations/room-reserved')<{
  roomId: string
  bookingId: string
}>()
