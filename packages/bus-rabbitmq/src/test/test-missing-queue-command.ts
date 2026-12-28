import { Command } from '@node-ts/bus-messages'

/**
 * Handled by the services that lose their queue. Other tests run at the same time, and would receive a type they share.
 */
export class TestMissingQueueCommand extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-missing-queue-command'
  $name = TestMissingQueueCommand.NAME
  $version = 0

  /**
   * @param value Identifies the command in assertions
   * @param holdHandler Keeps the handler waiting until the test releases it
   */
  constructor(
    readonly value: string,
    readonly holdHandler = false
  ) {
    super()
  }
}
