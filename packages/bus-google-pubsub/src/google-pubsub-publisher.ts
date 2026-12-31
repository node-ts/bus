import { MessageNotSendable, Milliseconds } from '@node-ts/bus-core'
import {
  MAX_ATTRIBUTES,
  MAX_MESSAGE_BYTES,
  sizeOfMessage
} from './assert-sendable'
import { GooglePubSubClients } from './google-pubsub-clients'
import { TRANSPORT_NAME } from './google-pubsub-topology'
import { NativeAttributes, splitAttributes } from './message-attributes'
import { explainIfDenied, hasCode, StatusCode } from './pubsub-error'

/**
 * How long a send that nothing repeats is tried for
 */
export const PUBLISH_TIMEOUT_MS: Milliseconds = 60_000

/**
 * Publishes messages, each in a request of its own, so that one that's refused doesn't take others with it
 */
export class GooglePubSubPublisher {
  constructor(private readonly clients: GooglePubSubClients) {}

  /**
   * Publishes a message, and resolves once Pub/Sub has it
   * @param topic the path of the topic
   * @param messageName the `$name` of the message, for errors
   * @param data its body
   * @param attributes its attributes, whose values can be longer than Pub/Sub allows
   * @param timeoutMs how long to try for
   * @throws MessageNotSendable if Pub/Sub refuses the message however often it's sent
   */
  async publish(
    topic: string,
    messageName: string,
    data: Uint8Array,
    attributes: NativeAttributes,
    timeoutMs: Milliseconds
  ): Promise<void> {
    const native = splitAttributes(attributes)
    const count = Object.keys(native).length
    const size = sizeOfMessage(data, native)
    if (count > MAX_ATTRIBUTES || size > MAX_MESSAGE_BYTES) {
      throw new MessageNotSendable(
        messageName,
        TRANSPORT_NAME,
        `it has ${count} attributes and ${size} bytes, and the most Pub/Sub allows is ${MAX_ATTRIBUTES} and ${MAX_MESSAGE_BYTES}`
      )
    }
    try {
      await this.clients.request(
        'publish a message',
        timeoutMs,
        async options =>
          this.clients.publisher.publish(
            { topic, messages: [{ data, attributes: native }] },
            options
          )
      )
    } catch (error) {
      if (hasCode(error, StatusCode.InvalidArgument)) {
        const refusal = new MessageNotSendable(
          messageName,
          TRANSPORT_NAME,
          'Pub/Sub refused it with INVALID_ARGUMENT'
        )
        refusal.cause = error
        throw refusal
      }
      throw explainIfDenied(error, 'roles/pubsub.publisher', topic)
    }
  }
}
