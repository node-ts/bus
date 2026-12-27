import { Command } from '@node-ts/bus-messages'

/**
 * Handled by the workflow instances whose state holds `value`
 */
export class TestFindLookupWorkflow extends Command {
  static NAME = '@node-ts/bus-test/test-find-lookup-workflow'
  $name = TestFindLookupWorkflow.NAME
  $version = 0

  lookupId: string

  value: unknown
}
