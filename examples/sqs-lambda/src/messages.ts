import { defineCommand, defineEvent } from '@node-ts/bus-messages'

export const ReserveRoom = defineCommand('hotel/reserve-room')<{
  roomId: string
  bookingId: string
}>()

export const RoomReserved = defineEvent('hotel/room-reserved')<{
  roomId: string
  bookingId: string
}>()
