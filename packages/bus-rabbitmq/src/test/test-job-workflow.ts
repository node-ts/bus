import { defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import { TestFinishJob } from './test-finish-job'
import { TestJob } from './test-job'
import { TestTask } from './test-task'

export class TestJobWorkflowState extends WorkflowState {
  static NAME = '@node-ts/bus-rabbitmq/test-job-workflow-state'
  $name = TestJobWorkflowState.NAME
  value: string
  isFinished: boolean
}

/**
 * A workflow whose second step sends a `TestTask`. The step is saved before the task is sent, so a redelivered
 * `TestFinishJob` doesn't send it again: if the first send rejects, the task is never sent.
 * @param started called when the first step is about to be saved
 * @param finishing called before the task is sent, which waits for it
 */
export const testJobWorkflow = (
  started: () => void,
  finishing: () => Promise<void>
) =>
  defineWorkflow(TestJobWorkflowState)
    .startedBy(TestJob, async ({ value }) => {
      started()
      return { value, isFinished: false }
    })
    .when(
      TestFinishJob,
      { lookup: ({ value }) => value, mapsTo: 'value' },
      async ({ value }, { isFinished }, ctx) => {
        if (isFinished) {
          return
        }
        await finishing()
        await ctx.send(new TestTask(value))
        return { isFinished: true }
      }
    )
