import { Command } from '@node-ts/bus-messages'

/**
 * Starts a workflow whose state holds `value`, for the lookups of `workflowStateRoundTripTests`
 */
export class TestStartLookupWorkflow extends Command {
  static NAME = '@node-ts/bus-test/test-start-lookup-workflow'
  $name = TestStartLookupWorkflow.NAME
  $version = 0

  value: unknown
}
