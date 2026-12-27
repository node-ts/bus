import { Command } from '@node-ts/bus-messages'

/**
 * Sent by the transport suite's handler of `TestLimitsRequest`, with the same id
 */
export class TestLimitsCommand extends Command {
  static NAME = '@node-ts/bus-test/test-limits-command'
  $name = TestLimitsCommand.NAME
  $version = 0

  constructor(readonly id: string) {
    super()
  }
}
