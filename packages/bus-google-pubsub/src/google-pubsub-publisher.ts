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
import { RequestBatcher } from './request-batcher'

/**
 * How long a send that nothing repeats is tried for
 */
export const PUBLISH_TIMEOUT_MS: Milliseconds = 60_000

/**
 * What a request can have that several messages share. Pub/Sub allows 1,000 messages and 10 MB.
 */
const SHARED_REQUEST = { items: 250, bytes: 5_000_000, requests: 10 }

/**
 * A message as it's published
 */
export interface OutgoingMessage {
  /**
   * The path of the topic
   */
  topic: string
  /**
   * The `$name` of the message, for errors
   */
  messageName: string
  data: Uint8Array
  /**
   * Its attributes, whose values can be longer than Pub/Sub allows
   */
  attributes: NativeAttributes
  /**
   * How long to try for
   */
  timeoutMs: Milliseconds
}

/**
 * Publishes messages, each in a request of its own, so that one that's refused doesn't take others with it
 */
export class GooglePubSubPublisher {
  private readonly shared = new RequestBatcher<OutgoingMessage>(
    async messages => this.request(messages),
    SHARED_REQUEST,
    ({ data, attributes }) => sizeOfMessage(data, attributes)
  )

  constructor(private readonly clients: GooglePubSubClients) {}

  /**
   * Publishes a message, and resolves once Pub/Sub has it
   * @throws MessageNotSendable if Pub/Sub refuses the message however often it's sent
   */
  async publish(message: OutgoingMessage): Promise<void> {
    await this.request([toNative(message)])
  }

  /**
   * Publishes a message in a request that it can share with others to the same topic. It's only for messages that Pub/Sub has
   * accepted before, since they'd all be refused with one that it doesn't accept.
   * @throws MessageNotSendable as `publish()` does
   */
  async publishWithOthers(message: OutgoingMessage): Promise<void> {
    await this.shared.add(message.topic, toNative(message))
  }

  /**
   * @param messages messages to the same topic, with their attributes split
   */
  private async request(messages: OutgoingMessage[]): Promise<void> {
    const [{ topic, messageName, timeoutMs }] = messages
    try {
      await this.clients.request(
        'publish a message',
        timeoutMs,
        async options =>
          this.clients.publisher.publish(
            {
              topic,
              messages: messages.map(({ data, attributes }) => ({
                data,
                attributes
              }))
            },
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

/**
 * Splits the attributes of a message, and checks that it isn't too large for Pub/Sub
 */
const toNative = (message: OutgoingMessage): OutgoingMessage => {
  const attributes = splitAttributes(message.attributes)
  const count = Object.keys(attributes).length
  const size = sizeOfMessage(message.data, attributes)
  if (count > MAX_ATTRIBUTES || size > MAX_MESSAGE_BYTES) {
    throw new MessageNotSendable(
      message.messageName,
      TRANSPORT_NAME,
      `it has ${count} attributes and ${size} bytes, and the most Pub/Sub allows is ${MAX_ATTRIBUTES} and ${MAX_MESSAGE_BYTES}`
    )
  }
  return { ...message, attributes }
}
