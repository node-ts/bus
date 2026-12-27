import { Command } from '@node-ts/bus-messages'

/**
 * Sent to the service, whose handler sends `TestTask`s
 */
export class TestJob extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-job'
  $name = TestJob.NAME
  $version = 0

  /**
   * @param value Identifies the job in assertions
   */
  constructor(readonly value: string) {
    super()
  }
}
