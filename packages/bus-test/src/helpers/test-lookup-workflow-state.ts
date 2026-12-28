import { WorkflowState } from '@node-ts/bus-core'

/**
 * The state of a workflow that's looked up by a field that can hold a value of any type
 */
export class TestLookupWorkflowState extends WorkflowState {
  static NAME = '@node-ts/bus-test/test-lookup-workflow-state'
  $name = TestLookupWorkflowState.NAME

  value: unknown
}
