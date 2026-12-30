import type { OutgoingMessage } from './outgoing-message'
import type { OutgoingMessageClaim } from './outgoing-message-claim'

/**
 * The error a transport refused a stored message with. It has no stack.
 */
export interface OutgoingMessageRefusalError {
  /**
   * Which refusal it is: `EndpointNotFound`, `MessageNotSendable` or `ReturnAddressInvalid`
   */
  name: string

  /**
   * What's wrong, in up to 1,000 characters. It never holds the text of a broker or driver, which could quote what's in
   * the message, but may name the broker's error code.
   */
  message: string
}

/**
 * A claim of a stored message that ended with the transport refusing the message
 */
export interface OutgoingMessageRefusal extends OutgoingMessageClaim {
  /**
   * What the transport refused it with
   */
  error: OutgoingMessageRefusalError
}

/**
 * A stored message that isn't sent any more, because the transport kept refusing it. It never holds the message's body,
 * its attributes or the address a reply is sent to.
 */
export interface ParkedOutgoingMessage {
  /**
   * Identifies the stored message. It's the message's `messageId`.
   */
  id: string

  /**
   * The `$name` of the message
   */
  messageName: string

  /**
   * Whether it's sent as a command, published as an event, or sent as a reply
   */
  kind: OutgoingMessage['kind']

  /**
   * When the message was due to be sent
   */
  dueAt: Date

  /**
   * When it was parked, by the store's clock
   */
  parkedAt: Date

  /**
   * How many times the transport refused it before it was parked
   */
  refusals: number

  /**
   * How many times it's been claimed, which includes the tries that failed in any other way
   */
  attempts: number

  /**
   * What the transport refused it with last
   */
  error: OutgoingMessageRefusalError
}

/**
 * Which parked messages to read
 */
export interface ParkedOutgoingMessagesQuery {
  /**
   * Only messages with these ids
   * @default undefined, which is any
   */
  ids?: string[] | undefined

  /**
   * Only messages with this `$name`
   * @default undefined, which is any
   */
  messageName?: string | undefined

  /**
   * The most messages to return
   */
  limit: number

  /**
   * Only messages whose id comes after this one, which is the last id of the page before
   * @default undefined, which starts from the first
   */
  after?: string | undefined
}
