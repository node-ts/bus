import { inspect } from '../../util/node-builtins'

/**
 * Thrown by `initialize()` and `provision()` when the function of a schedule can't create its message, or the transport
 * would refuse it. When that only happens for a later occurrence, it's logged.
 */
export class ScheduledMessageInvalid extends Error {
  readonly help =
    "Correct the function given to defineSchedule(). It has to return a message, always of the same type, straight away. The bus also calls it when it's provisioned and initialized, to learn which message that is, so it mustn't have side effects or need anything that's only there later."

  /**
   * @param scheduleId the id of the schedule
   * @param reason what's wrong with its message
   * @param cause what the function or the transport threw
   */
  constructor(
    readonly scheduleId: string,
    readonly reason: string,
    cause?: unknown
  ) {
    super(
      `Schedule ${inspect(scheduleId)} can't send its message: ${reason}`,
      cause === undefined ? undefined : { cause }
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
