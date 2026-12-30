import { inspect } from '../../util/node-builtins'

/**
 * Thrown by `occurrencesOf()` when it can't tell which times to list
 */
export class InvalidOccurrencesOptions extends Error {
  readonly help =
    "Pass a valid date and a whole number, such as { after: new Date('2026-10-02'), count: 3 }."

  /**
   * @param scheduleId the id of the schedule
   * @param after what was passed as `after`
   * @param count what was passed as `count`
   */
  constructor(
    readonly scheduleId: string,
    readonly after: unknown,
    readonly count: unknown
  ) {
    super(
      `Can't list ${inspect(count)} occurrences of schedule ${inspect(scheduleId)} after ${inspect(after)}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
