import { Logger } from '@nestjs/common'
import { testWorkflow, WorkflowStatus } from '@node-ts/bus-core'
import { RoomReserved } from '../messages.js'
import { HOLD_MS, reservationWorkflow } from './reservation.workflow.js'

describe('reservationWorkflow', () => {
  // Keeps what the workflow logs out of the test results
  beforeAll(() => Logger.overrideLogger(false))

  it('should hold the room, then release it', async () => {
    const reservation = testWorkflow(reservationWorkflow)

    const reserved = await reservation.when(
      RoomReserved({ roomId: 'room-1', bookingId: 'booking-1' })
    )
    expect(reserved.state?.status).toBe('held')

    // Moves the clock on, so the test doesn't wait
    const [expired] = await reservation.advanceTime(HOLD_MS)
    expect(expired?.state?.status).toBe('released')
    expect(expired?.status).toBe(WorkflowStatus.Complete)
  })
})
