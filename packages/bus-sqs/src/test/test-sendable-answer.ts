import { Event } from '@node-ts/bus-messages'

/**
 * Answers a `TestSendableRequest` with the same id, or is sent on a schedule
 */
export class TestSendableAnswer extends Event {
  static NAME = '@node-ts/bus-sqs/test-sendable-answer'
  $name = TestSendableAnswer.NAME
  $version = 0

  constructor(readonly id: string) {
    super()
  }
}
