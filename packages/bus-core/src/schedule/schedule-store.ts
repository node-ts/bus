import { Milliseconds } from '../util'
import { isInstanceOf } from '../util/error-text'
import {
  Persistence,
  WorkflowStateVersionConflict
} from '../workflow/persistence'
import { WorkflowStatus } from '../workflow/workflow-state'
import { hashedUuid } from './hashed-uuid'
import { Schedule } from './schedule'
import { ScheduleState } from './schedule-state'

type StateStore = Pick<Persistence, 'getWorkflowState' | 'saveWorkflowState'>

/**
 * How far ahead of the clock a time may be that another instance wrote. A later one was written by a clock that was wrong.
 */
export const MAX_AHEAD_MS: Milliseconds = 60_000

/**
 * How often to save a state that others are saving too, as when many instances start at once
 */
const MAX_REGISTRATION_ATTEMPTS = 10

/**
 * Describes when a schedule is due, to notice when that's changed
 */
const definitionOf = ({ cron, timeZone, every }: Schedule): string =>
  every === undefined
    ? `${cron!.trim().split(/\s+/).join(' ')} ${timeZone}`
    : `every ${every}`

/**
 * Reads and saves how far the schedules of an endpoint have got
 */
export class ScheduleStore {
  constructor(
    private readonly persistence: StateStore,
    private readonly endpoint: string
  ) {}

  /**
   * Gets the state of a schedule, or `undefined` if it has none
   */
  async read(schedule: Schedule): Promise<ScheduleState | undefined> {
    const states = await this.persistence.getWorkflowState({
      workflowStateType: ScheduleState,
      field: 'key',
      value: this.keyOf(schedule),
      includeCompleted: true
    })
    // Two instances that start at once can both insert it on a database without a unique index, such as MongoDB. Only the
    // latest is saved from then on.
    return states.sort((a, b) => b.$version - a.$version)[0]
  }

  /**
   * Saves the state of a schedule that's started for the first time, or with another definition. What an instance with the old
   * definition still sends doesn't depend on it.
   * @param now the current time, before which nothing was missed
   * @returns the time from which occurrences count, which is `now` unless it was started like this before
   */
  async register(schedule: Schedule, now: Milliseconds): Promise<Milliseconds> {
    for (let attempt = 1; ; attempt++) {
      const state = await this.read(schedule)
      if (state?.definition === definitionOf(schedule)) {
        // The first can come from a clock that was ahead, which mustn't hide what was missed until it's caught up with
        const isUsable = (time: number) => time <= now + MAX_AHEAD_MS
        const from = [state.since, state.last ?? '']
          .map(Date.parse)
          .find(isUsable)
        return Math.min(from ?? now, now)
      }
      try {
        await this.save(schedule, state, { since: now })
        return now
      } catch (error) {
        // Another instance may have saved it first, which a database reports in its own way for a new one
        const isTaken =
          isInstanceOf(error, WorkflowStateVersionConflict) ||
          (!state && !!(await this.read(schedule)))
        if (!isTaken || attempt === MAX_REGISTRATION_ATTEMPTS) {
          throw error
        }
      }
    }
  }

  /**
   * Saves that the message of an occurrence is being sent
   * @param state what was read before
   * @param store the transaction it's sent in
   * @throws WorkflowStateVersionConflict if it was saved since it was read
   */
  async saveSent(
    schedule: Schedule,
    state: ScheduleState,
    occurrence: Milliseconds,
    store: StateStore
  ): Promise<void> {
    await this.save(schedule, state, { last: occurrence }, store)
  }

  private keyOf({ id }: Schedule): string {
    return JSON.stringify([this.endpoint, id])
  }

  private async save(
    schedule: Schedule,
    state: ScheduleState | undefined,
    change: { since?: Milliseconds; last?: Milliseconds },
    store = this.persistence
  ): Promise<void> {
    const key = this.keyOf(schedule)
    const definition = definitionOf(schedule)
    const toText = (time: Milliseconds) => new Date(time).toISOString()
    const last = change.last === undefined ? state?.last : toText(change.last)
    // During a rolling deploy, two definitions take turns
    const since =
      change.since === undefined && state?.definition === definition
        ? state.since
        : toText(change.since ?? change.last!)
    const saved: ScheduleState = {
      $name: ScheduleState.NAME,
      // Every instance gives a new state the same id, which a unique key then takes only once
      $workflowId: hashedUuid('schedule', key),
      $version: state?.$version ?? 0,
      $status: WorkflowStatus.Running,
      key,
      endpoint: this.endpoint,
      scheduleId: schedule.id,
      definition,
      since,
      last: last ?? null
    }
    await store.saveWorkflowState(saved)
  }
}
