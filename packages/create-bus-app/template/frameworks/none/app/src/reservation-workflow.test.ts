import { testWorkflow, WorkflowStatus } from '@node-ts/bus-core'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RoomReserved } from './messages.js'
import { HOLD_MS, reservationWorkflow } from './reservation-workflow.js'

test('holds the room, then releases it', async () => {
  const reservation = testWorkflow(reservationWorkflow)

  const reserved = await reservation.when(
    RoomReserved({ roomId: 'room-1', bookingId: 'booking-1' })
  )
  assert.equal(reserved.state?.status, 'held')

  // Moves the clock on, so the test doesn't wait
  const [expired] = await reservation.advanceTime(HOLD_MS)
  assert.equal(expired?.state?.status, 'released')
  assert.equal(expired?.status, WorkflowStatus.Complete)
})
