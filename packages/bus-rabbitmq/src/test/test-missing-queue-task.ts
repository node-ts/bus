import { Command } from '@node-ts/bus-messages'

/**
 * Sent by the services that lose their queue, which don't handle it
 */
export class TestMissingQueueTask extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-missing-queue-task'
  $name = TestMissingQueueTask.NAME
  $version = 0

  /**
   * @param value Identifies the task in assertions
   */
  constructor(readonly value: string) {
    super()
  }
}
