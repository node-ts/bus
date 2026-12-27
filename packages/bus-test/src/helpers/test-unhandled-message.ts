import { Message } from '@node-ts/bus-messages'

/**
 * A message the transport tests' bus has no handler for
 */
export class TestUnhandledMessage extends Message {
  static NAME = '@node-ts/bus-test/test-unhandled-message'
  $name = TestUnhandledMessage.NAME
  $version = 0

  constructor(readonly id: string) {
    super()
  }
}
