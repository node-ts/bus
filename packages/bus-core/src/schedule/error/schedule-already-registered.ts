import { inspect } from '../../util/node-builtins'

/**
 * Thrown by `withSchedule()` when the bus already has a schedule with the same id
 */
export class ScheduleAlreadyRegistered extends Error {
  readonly help =
    'Give each schedule of a bus an id of its own, and pass each to withSchedule() once.'

  /**
   * @param scheduleId the id both schedules have
   */
  constructor(readonly scheduleId: string) {
    super(`The bus already has a schedule ${inspect(scheduleId)}`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
