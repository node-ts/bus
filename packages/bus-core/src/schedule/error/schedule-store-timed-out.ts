import { Milliseconds } from '../../util'
import { inspect } from '../../util/node-builtins'

/**
 * Thrown by `start()` when the persistence doesn't answer in time for a schedule. Once the bus has started, it's logged, and
 * the schedule is tried again.
 */
export class ScheduleStoreTimedOut extends Error {
  readonly help =
    "Check that the database answers, that its connection pool has connections to spare, and that no outgoing middleware waits for good. If the connection went silent, this one stays in use until it's closed, and while two do, this process sends no schedule's message."

  /**
   * @param scheduleId the id of the schedule
   * @param timeoutMs how long the bus waited
   */
  constructor(
    readonly scheduleId: string,
    readonly timeoutMs: Milliseconds
  ) {
    super(
      `Schedule ${inspect(scheduleId)} wasn't read, or its message sent, within ${timeoutMs}ms`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
