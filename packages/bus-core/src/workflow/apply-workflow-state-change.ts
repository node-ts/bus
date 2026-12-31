import { Serializer } from '../serialization'
import { ClassConstructor } from '../util'
import { WorkflowKeyChanged } from './error'
import { toPersistedLookupValue } from './to-persisted-lookup-value'
import { WorkflowState, WorkflowStatus } from './workflow-state'
import { WorkflowHandlerResult } from './workflow-state-change'

/**
 * The field that holds the key of a workflow whose `startedBy` handlers have a mapping
 */
export interface WorkflowKeyField {
  workflowName: string
  mapsTo: string
  /**
   * The serializer of the bus, which writes the field
   */
  serializer?: Serializer
}

/**
 * Applies what a workflow handler returned to the state it was called with, the way the bus saves it: the returned
 * changes are merged over the state, and `$workflowId`, `$version` and `$name` are kept, since the bus manages them.
 * A new instance (`$version` 0) is saved even when its `startedBy` handler returns nothing. Internal: the workflow
 * registry and `testWorkflow` share it, and it isn't exported from the package.
 * @param workflowState the state the handler was called with
 * @param workflowStateChange what the handler returned
 * @param workflowStateType the class of the workflow state
 * @param keyField the field that holds the workflow's key, if it has one
 * @returns the state to save, or `undefined` when there's nothing to save: the handler returned `discard()`, or
 * returned nothing for an instance that's already saved
 * @throws WorkflowKeyChanged if the handler returned another value for the key
 */
export const applyWorkflowStateChange = <TWorkflowState extends WorkflowState>(
  workflowState: Readonly<TWorkflowState>,
  workflowStateChange: WorkflowHandlerResult<TWorkflowState>,
  workflowStateType: ClassConstructor<TWorkflowState>,
  keyField?: WorkflowKeyField
): TWorkflowState | undefined => {
  if (
    workflowStateChange &&
    workflowStateChange.$status === WorkflowStatus.Discard
  ) {
    return undefined
  }
  if (!workflowStateChange && workflowState.$version !== 0) {
    return undefined
  }
  const updatedWorkflowState = Object.assign(
    new workflowStateType(),
    workflowState,
    workflowStateChange,
    // Managed by the bus, so a handler that returns a copy of the state, or other values, can't change them
    {
      $workflowId: workflowState.$workflowId,
      $version: workflowState.$version,
      $name: workflowState.$name
    }
  )
  if (
    keyField &&
    hasKeyChanged(workflowState, updatedWorkflowState, keyField)
  ) {
    throw new WorkflowKeyChanged(keyField.workflowName, keyField.mapsTo)
  }
  return updatedWorkflowState
}

/**
 * Whether the key was changed. An instance that was saved without a value for it, such as before the workflow had a key,
 * may still be given one.
 */
const hasKeyChanged = (
  before: Readonly<WorkflowState>,
  after: Readonly<WorkflowState>,
  { mapsTo, serializer }: WorkflowKeyField
): boolean => {
  const valueIn = (workflowState: Readonly<WorkflowState>) =>
    toPersistedLookupValue(
      (workflowState as unknown as Record<string, unknown>)[mapsTo],
      serializer
    )
  const key = valueIn(before)
  return key !== undefined && valueIn(after) !== key
}
