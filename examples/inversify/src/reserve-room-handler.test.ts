import 'reflect-metadata'

import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ReserveRoom } from './messages.js'
import { ReserveRoomHandler } from './reserve-room-handler.js'
import { RoomCalendar } from './room-calendar.js'

test('reserves the room', async () => {
  // It's an ordinary class, so the test needs no container
  const calendar = new RoomCalendar()
  await new ReserveRoomHandler(calendar).handle(
    ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }),
    messageAttributes(),
    handlerContext()
  )
  assert.equal(calendar.bookingOf('room-1'), 'booking-1')
})
