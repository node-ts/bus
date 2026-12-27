import { Command } from '@node-ts/bus-messages'

/**
 * Handled by the workflow instance whose id is in its `workflowId` sticky attribute
 */
export class TestFindWorkflowById extends Command {
  static NAME = '@node-ts/bus-test/test-find-workflow-by-id'
  $name = TestFindWorkflowById.NAME
  $version = 0

  lookupId: string
}
