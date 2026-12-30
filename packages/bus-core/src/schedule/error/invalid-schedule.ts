import { inspect } from '../../util/node-builtins'

/**
 * Thrown by `defineSchedule()` when a schedule could never work, such as when its cron expression isn't valid, and by
 * `withSchedule()` when it's given something else than a schedule
 */
export class InvalidSchedule extends Error {
  readonly help =
    "Correct it where it's declared with defineSchedule(). See https://node-ts.github.io/bus/guide/recurring-messages"

  /**
   * @param scheduleId the id of the schedule, or `undefined` if it isn't one
   * @param reason what's wrong with it
   */
  constructor(
    readonly scheduleId: string | undefined,
    readonly reason: string
  ) {
    super(
      scheduleId === undefined
        ? `A schedule isn't valid: ${reason}`
        : `Schedule ${inspect(scheduleId, { maxStringLength: 200 })} isn't valid: ${reason}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
