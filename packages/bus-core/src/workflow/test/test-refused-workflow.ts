import { MessageAttributes } from '@node-ts/bus-messages'
import { HandlerContext } from '../../handler'
import { TestCommand2 } from '../../test/test-command-2'
import { TestCommand3 } from '../../test/test-command-3'
import { defineWorkflow } from '../define-workflow'
import { Workflow, WorkflowMapper } from '../workflow'
import { TestWorkflowState } from './test-workflow-state'

/**
 * Sends a command when it starts, then returns its state, for tests whose transport refuses the command
 */
export class TestRefusedClassWorkflow extends Workflow<TestWorkflowState> {
  configureWorkflow(
    mapper: WorkflowMapper<TestWorkflowState, TestRefusedClassWorkflow>
  ): void {
    mapper.withState(TestWorkflowState).startedBy(TestCommand3, 'start')
  }

  async start(
    _command: TestCommand3,
    _state: Readonly<TestWorkflowState>,
    _attributes: MessageAttributes,
    ctx: HandlerContext
  ) {
    await ctx.send(new TestCommand2())
    return { property1: 'started' }
  }
}

/**
 * The function equivalent of `TestRefusedClassWorkflow`, which doesn't await its send
 */
export const testRefusedWorkflow = defineWorkflow(TestWorkflowState).startedBy(
  TestCommand3,
  (_command, _state, ctx) => {
    void ctx.send(new TestCommand2())
    return { property1: 'started' }
  }
)
