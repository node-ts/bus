import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { TransportHeaders } from './transport-send-options'

/**
 * A message the bus is about to send, as the outgoing middleware left it, which `Transport.assertSendable()` checks
 */
export interface TransportOutgoingMessage {
  /**
   * The command or event being sent
   */
  message: Message

  /**
   * Its attributes, including those inherited from the message being handled: `correlationId` and `stickyAttributes`.
   * Whoever sent that message chose them, so they can hold anything a queue can.
   */
  attributes: MessageAttributes

  /**
   * Native headers to send with the message, as set by outgoing middleware. Empty if it set none.
   */
  headers: TransportHeaders

  /**
   * The address a reply is sent to with `sendToAddress()`. Not set for a message sent with `send()` or `publish()`,
   * which a broker may have other limits for.
   */
  destination?: string | undefined
}
