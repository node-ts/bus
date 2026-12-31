import {
  Bus,
  causedBy,
  deadLetter,
  defaultRecoverability,
  exponentialBackoff,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  HandlerNotRegistered,
  MessageNotSendable,
  RecoverabilityPolicy,
  retry
} from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { deepStrictEqual } from 'node:assert'
import { messageTypes } from './message-types.generated.js'
import { ReserveRoom } from './messages/index.js'
import { reservationService } from './services/index.js'

// #region default
/**
 * Thrown when a booking breaks a business rule, which no retry can fix
 */
export class InvalidBooking extends Error {}

Bus.configure()
  .withMessageTypes(messageTypes)
  .withRecoverability(
    defaultRecoverability({
      // Handle each message up to 5 times before dead-lettering it
      maxAttempts: 5,
      delay: exponentialBackoff({ initialDelay: 1_000, factor: 2 }),
      unrecoverable: [InvalidBooking]
    })
  )
// #endregion default

// #region custom
/**
 * Thrown when a downstream service rate limits us
 */
export class RateLimited extends Error {}

const reservationsPolicy: RecoverabilityPolicy = ({
  error,
  failedAttempts
}) => {
  if (causedBy(error, [InvalidBooking])) {
    return deadLetter()
  }
  if (causedBy(error, [RateLimited])) {
    // Back off for a minute at a time, and keep trying for longer
    return failedAttempts < 20 ? retry(60_000) : deadLetter()
  }
  return failedAttempts < 5 ? retry(1_000 * failedAttempts) : deadLetter()
}

Bus.configure()
  .withMessageTypes(messageTypes)
  .withRecoverability(reservationsPolicy)
// #endregion custom

// #region not-sendable
Bus.configure().withRecoverability(
  defaultRecoverability({ unrecoverable: [MessageNotSendable] })
)
// #endregion not-sendable

// #region testing
// A policy is a plain function, so test it by calling it
deepStrictEqual(
  reservationsPolicy({
    error: new InvalidBooking(),
    message: ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }),
    attributes: messageAttributes(),
    failedAttempts: 1
  }),
  deadLetter()
)
// #endregion testing

// #region fail-message
export const reserveRoomOrFail = handlerFor(
  ReserveRoom,
  async (command, _attributes, ctx) => {
    if (!command.bookingId) {
      // Retrying can't fix it, so dead-letter it once the handler returns
      await ctx.failMessage()
      return
    }
    await reservationService.reserveRoom(command.roomId, command.bookingId)
  }
)
// #endregion fail-message

// #region abandoned-message-limit
Bus.configure()
  .withMessageTypes(messageTypes)
  // Handlers that need a lot of memory: stop a message that runs out of it sooner
  .withAbandonedMessageLimit(3)
// #endregion abandoned-message-limit

// #region unhandled-policy
const otherFailures = defaultRecoverability({ maxAttempts: 5, delay: 1_000 })
const untilDeployed = exponentialBackoff({
  initialDelay: 1_000,
  factor: 3,
  maxDelay: 30 * 60_000
})

const rolloutPolicy: RecoverabilityPolicy = failure => {
  if (causedBy(failure.error, [HandlerNotRegistered])) {
    // 14 attempts over about 3 hours, for a new instance to take the message
    return failure.failedAttempts < 14
      ? retry(untilDeployed(failure.failedAttempts))
      : deadLetter()
  }
  return otherFailures(failure)
}

Bus.configure().withMessageTypes(messageTypes).withRecoverability(rolloutPolicy)
// #endregion unhandled-policy

// #region discard-unhandled
Bus.configure()
  .withMessageTypes(messageTypes)
  .withUnhandledMessages({
    // Its handler was removed, but the queue is still subscribed to it
    discard: ({ $name }) => $name === 'my-app/reservations/room-inspected'
  })
// #endregion discard-unhandled

// #region read-failure
/**
 * Logs why a dead-lettered message failed
 * @param headers the message's headers, such as `properties.headers` of a RabbitMQ message
 */
export const logDeadLetter = (headers: Record<string, unknown>): void => {
  const failure = fromFailureHeader(headers[FAILURE_HEADER])
  if (failure) {
    console.log(
      `${failure.error.name}: ${failure.error.message}`,
      `after ${failure.failedAttempts} attempts on ${failure.endpoint}`
    )
  }
}
// #endregion read-failure
