import { Command } from '@node-ts/bus-messages'

/**
 * A request put on the queue with attributes SNS refuses. It and `TestSendableAnswer` have their own topics, so they
 * aren't delivered to queues used by other tests.
 */
export class TestSendableRequest extends Command {
  static NAME = '@node-ts/bus-sqs/test-sendable-request'
  $name = TestSendableRequest.NAME
  $version = 0

  /**
   * @param id Identifies the request, and its answer
   * @param isReplied Whether its handler answers with `reply()` rather than `publish()`
   */
  constructor(
    readonly id: string,
    readonly isReplied: boolean
  ) {
    super()
  }
}
