import { Command } from '@node-ts/bus-messages'

/**
 * Its handler fails the first time, and the suite's recoverability policy retries it after a longer delay
 */
export class TestRetryLaterMessage extends Command {
  static NAME = '@node-ts/bus-test/test-retry-later-message'
  $name = TestRetryLaterMessage.NAME
  $version = 0

  constructor(readonly id: string) {
    super()
  }
}
