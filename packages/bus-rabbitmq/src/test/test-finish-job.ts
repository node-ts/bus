import { Command } from '@node-ts/bus-messages'

/**
 * The second step of `testJobWorkflow`
 */
export class TestFinishJob extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-finish-job'
  $name = TestFinishJob.NAME
  $version = 0

  /**
   * @param value The value of the `TestJob` that started the workflow
   */
  constructor(readonly value: string) {
    super()
  }
}
