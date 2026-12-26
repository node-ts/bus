import { Command } from '@node-ts/bus-messages'

/**
 * Handled by the service whose retries and dead letters are tested
 */
export class TestSettlingJob extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-settling-job'
  $name = TestSettlingJob.NAME
  $version = 0

  /**
   * @param value Identifies the job in assertions
   */
  constructor(readonly value: string) {
    super()
  }
}
