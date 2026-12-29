import { Message, MessageAttributes } from '@node-ts/bus-messages'

/**
 * A message from the transport provider that encapsulates the raw message
 * plus the domain message payload
 */
export interface TransportMessage<TransportMessageType> {
  /**
   * Uniquely identify the message
   */
  id: string | undefined

  /**
   * The domain message payload transmitted in the payload, as it was received. The bus applies a schema the message is
   * declared with to a copy, for its handlers.
   */
  domainMessage: Message

  /**
   * The raw message as it was received from the transport
   */
  raw: TransportMessageType

  /**
   * Additional attributes and metadata that was sent along with the message
   */
  attributes: MessageAttributes

  /**
   * How many times handling this message has failed before this delivery, so `0` the first time it's received. The
   * bus passes it, plus one for the current failure, to its recoverability policy.
   */
  failedAttempts: number

  /**
   * How many deliveries in a row, before this one, ended without the message being settled: the process stopped, the
   * connection was lost, or the time a receiver has to handle it ran out. `0` once it's returned for a retry. Leave it
   * out if the transport can't tell these from failed attempts. The bus dead-letters a message that reaches its limit (see
   * `withAbandonedMessageLimit()`).
   */
  abandonedDeliveries?: number

  /**
   * Why the message can't be read. A `Receiver` sets it so that only this message fails, rather than throwing from
   * `receive()`, which fails the whole batch. The bus reports the message as failed with this error, without running
   * middleware, handlers or the recoverability policy, and leaves it on the queue. `domainMessage` is then only a
   * placeholder, with a `$name` that says so.
   *
   * A receiver that wraps another one and rebuilds its messages must keep this, otherwise the bad record is reported
   * as handled and Lambda deletes it.
   */
  readError?: Error
}
