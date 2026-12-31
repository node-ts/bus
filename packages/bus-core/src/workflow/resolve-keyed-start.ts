import { WorkflowStartMapping } from './message-workflow-mapping'
import { WorkflowState, WorkflowStatus } from './workflow-state'

/**
 * What a message that starts a workflow by a key does: starts an instance, continues those that run, or is ignored because
 * of instances that run or have completed
 */
export type KeyedStart<TWorkflowState extends WorkflowState> =
  | { action: 'start' }
  | {
      action: 'continue' | 'ignoreRunning' | 'ignoreCompleted'
      instances: TWorkflowState[]
    }

/**
 * Decides what a message that starts a workflow by a key does. The workflow registry and `testWorkflow()` share it.
 * @param found the instances that have the message's key
 * @param mapping what to do when one is running or has completed
 */
export const resolveKeyedStart = <TWorkflowState extends WorkflowState>(
  found: TWorkflowState[],
  {
    ifRunning,
    ifCompleted
  }: Pick<WorkflowStartMapping, 'ifRunning' | 'ifCompleted'>
): KeyedStart<TWorkflowState> => {
  const running = found.filter(
    ({ $status }) => $status !== WorkflowStatus.Complete
  )
  if (running.length) {
    return {
      action: ifRunning === 'continue' ? 'continue' : 'ignoreRunning',
      instances: running
    }
  }
  return found.length && ifCompleted !== 'startNew'
    ? { action: 'ignoreCompleted', instances: found }
    : { action: 'start' }
}
