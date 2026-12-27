import { Command } from '@node-ts/bus-messages'

/**
 * A request that the transport suite's handler answers by sending messages with sticky attributes at the limits of the
 * transport's broker
 */
export class TestLimitsRequest extends Command {
  static NAME = '@node-ts/bus-test/test-limits-request'
  $name = TestLimitsRequest.NAME
  $version = 0

  constructor(readonly id: string) {
    super()
  }
}
