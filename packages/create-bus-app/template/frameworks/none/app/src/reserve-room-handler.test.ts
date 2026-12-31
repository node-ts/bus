import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ReserveRoom, RoomReserved } from './messages.js'
import { reserveRoomHandler } from './reserve-room-handler.js'

test('publishes that the room is reserved', async () => {
  // Records what the handler sends, instead of sending it
  const ctx = handlerContext()

  await reserveRoomHandler.messageHandler(
    ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }),
    messageAttributes(),
    ctx
  )

  assert.deepEqual(
    ctx.published.map(({ message }) => message),
    [RoomReserved({ roomId: 'room-1', bookingId: 'booking-1' })]
  )
})
