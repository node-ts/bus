import { Command } from '@node-ts/bus-messages'

/**
 * Sent by the service to a queue the test reads
 */
export class TestTask extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-task'
  $name = TestTask.NAME
  $version = 0

  /**
   * @param value Identifies the task in assertions
   */
  constructor(readonly value: string) {
    super()
  }
}
