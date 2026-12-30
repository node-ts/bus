import { WORKFLOW_STATE } from './is-workflow-state-class'

/**
 * Where a workflow instance is in its life, which the bus keeps in the `$status` of its state
 */
export enum WorkflowStatus {
  /**
   * The workflow is still active and has not yet finished
   */
  Running = 'running',

  /**
   * The workflow has completed and will not receive further messages
   */
  Complete = 'complete',

  /**
   * A pseudo status to indicate that changes to the current state should not be persisted
   */
  Discard = 'discard'
}

/**
 * A base workflow state definition to model and persist the state of a workflow throughout
 * its lifespan.
 */
export abstract class WorkflowState {
  // Not a declared member, which would be in the published types: an exported class expression that extends this
  // wouldn't compile with `declaration: true`, and the types of two versions of bus-core would be incompatible
  static {
    Object.defineProperty(this, WORKFLOW_STATE, { value: true })
  }

  /**
   * Unique identifier of the workflow state
   */
  $workflowId: string

  /**
   * Used to manage concurrency when storing the workflow state. This value is incremented
   * each time the data is persisted which keeps locking of data low.
   */
  $version = 0

  /**
   * Marks if the workflow is currently running or has ended
   */
  $status: WorkflowStatus

  /**
   * A unique name for the workflow state, which it's stored and found by, so two workflows can't share one. This should
   * be formatted in a namespace style, ie: 'company/application/workflow-name'
   * eg: readonly $name = 'node-ts/bus-core/my-workflow'
   *
   * Declare it as a field, as above, not as a getter: only fields are saved with the state.
   */
  abstract readonly $name: string
}

/**
 * A workflow's state class, which the bus constructs with no arguments
 */
export type WorkflowStateConstructor<
  TWorkflowState extends WorkflowState = WorkflowState
> = new () => TWorkflowState
