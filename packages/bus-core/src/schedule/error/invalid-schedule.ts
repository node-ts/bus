import { inspect } from '../../util/node-builtins'

/**
 * Thrown by `defineSchedule()` when a schedule could never work, such as when its cron expression isn't valid
 */
export class InvalidSchedule extends Error {
  readonly help =
    "Correct it where it's declared with defineSchedule(). See https://node-ts.github.io/bus/guide/recurring-messages"

  /**
   * @param scheduleId the id of the schedule
   * @param reason what's wrong with it
   */
  constructor(
    readonly scheduleId: string,
    readonly reason: string
  ) {
    super(`Schedule ${inspect(scheduleId)} isn't valid: ${reason}`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
