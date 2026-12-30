import { inspect } from '../../util/node-builtins'

/**
 * Thrown by `withSchedule()` when it's given something that `defineSchedule()` didn't return
 */
export class ScheduleNotRecognized extends Error {
  readonly help =
    "Pass what defineSchedule() returns. If it's undefined, look for a circular import between the module that declares the schedule and the one that configures the bus."

  /**
   * @param schedule what was passed to `withSchedule()`
   */
  constructor(readonly schedule: unknown) {
    super(
      `withSchedule() takes schedules, but was given ${inspect(schedule, { depth: 0 })}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
