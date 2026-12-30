import { Logger } from '@nestjs/common'
import { defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import { HoldExpired, RoomReserved } from '../messages.js'

const logger = new Logger('ReservationWorkflow')

/**
 * How long a room is held for its guest. It's short so that you can watch it run out.
 */
export const HOLD_MS = 10_000

/**
 * What the workflow remembers about each reservation
 */
export class ReservationState extends WorkflowState {
  static readonly NAME = 'my-service/reservation-state'
  readonly $name = ReservationState.NAME

  roomId!: string
  bookingId!: string
  status!: 'held' | 'released'
}

/**
 * Follows a reservation from its first event to its last, which can be days apart
 */
export const reservationWorkflow = defineWorkflow(ReservationState)
  .startedBy(RoomReserved, async ({ roomId, bookingId }, _state, ctx) => {
    // The timeout, which comes back to this reservation only
    await ctx.send(new HoldExpired(), { deliverAfter: HOLD_MS })
    return { roomId, bookingId, status: 'held' as const }
  })
  .when(HoldExpired, (_timeout, { roomId, bookingId, status }, ctx) => {
    // The timeout still arrives if something else happened first, such as a payment
    if (status !== 'held') {
      return
    }
    logger.log(`Released ${roomId}, since booking ${bookingId} wasn't paid`)
    return ctx.complete({ status: 'released' })
  })
