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
   * The domain message payload transmitted in the payload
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
