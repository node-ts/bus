import { ClassConstructor } from '../util'
import { WorkflowStateNameNotField } from './error'
import { WorkflowState } from './workflow-state'

/**
 * Gets the name a workflow's state is stored under, by creating a state. Internal: it isn't exported from the package.
 * @param workflowStateType the class of the workflow state
 * @returns its `$name`
 * @throws WorkflowStateNameNotField if copying the state's fields, as saving it does, would lose its `$name`
 */
export const getWorkflowStateName = (
  workflowStateType: ClassConstructor<WorkflowState>
): string => {
  const workflowState = new workflowStateType()
  const field = Object.getOwnPropertyDescriptor(workflowState, '$name')
  if (!field?.value || !field.enumerable || !field.writable) {
    throw new WorkflowStateNameNotField(
      workflowStateType.name,
      workflowState.$name
    )
  }
  return workflowState.$name
}
