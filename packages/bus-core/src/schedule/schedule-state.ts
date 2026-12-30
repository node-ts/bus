import { PersistedWorkflow } from '../workflow/persistence'
import { WorkflowState } from '../workflow/workflow-state'

/**
 * How far a schedule has got. It's stored like the state of a workflow, so any persistence can, and its table or collection
 * is provisioned, checked and granted like theirs. Times are ISO strings, since a persistence stores plain JSON.
 */
export class ScheduleState extends WorkflowState {
  static readonly NAME = 'bus_schedules'
  readonly $name = ScheduleState.NAME
  /**
   * The endpoint and id of the schedule in one field, which it's looked up by
   */
  key: string
  endpoint: string
  scheduleId: string
  /**
   * The cron expression and time zone, or the interval
   */
  definition: string
  /**
   * When it was first started with that definition. Earlier times weren't missed.
   */
  since: string
  /**
   * The last time its message was sent for
   */
  last: string | null
}

/**
 * What the persistence stores for a bus with schedules
 */
export const PERSISTED_SCHEDULES: PersistedWorkflow = {
  workflowStateType: ScheduleState,
  lookupFields: ['key']
}
