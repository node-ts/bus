import { Command, Event, Message } from '@node-ts/bus-messages'
import { OutgoingDraft } from '../outbox/outboxed-message'
import { MessageSerializer } from '../serialization'
import {
  Transport,
  TransportReplyNotSupported,
  TransportSendOptions
} from '../transport'
import { Milliseconds } from '../util'
import { OutgoingMessageDestinationMissing } from './error'
import { OutgoingMessage } from './outgoing-message'

/**
 * Turns an outgoing message, whether it was just sent or is stored in the persistence, into a call of the transport
 */
export class TransportSender {
  constructor(
    private readonly transport: Pick<
      Transport,
      'send' | 'publish' | 'sendToAddress'
    >,
    private readonly messageSerializer: MessageSerializer
  ) {}

  /**
   * Sends, publishes or replies with a message on the transport, with the headers set by outgoing middleware
   * @param timeoutMs how long the bus waits for it, given only for a stored message, which is sent again if it fails
   */
  async dispatchToTransport(
    outgoingMessage: OutgoingDraft,
    timeoutMs?: Milliseconds
  ): Promise<void> {
    const { attributes, headers } = outgoingMessage
    const sendOptions: TransportSendOptions = {
      headers,
      ...(timeoutMs === undefined ? {} : { timeoutMs })
    }
    switch (outgoingMessage.kind) {
      case 'send':
        await this.transport.send(
          outgoingMessage.message,
          attributes,
          sendOptions
        )
        return
      case 'publish':
        await this.transport.publish(
          outgoingMessage.message,
          attributes,
          sendOptions
        )
        return
      case 'reply':
        if (!this.transport.sendToAddress) {
          // reply() checked this, so it only happens if the transport changed since
          throw new TransportReplyNotSupported(
            this.transport.constructor.name,
            outgoingMessage.message.$name
          )
        }
        await this.transport.sendToAddress(
          outgoingMessage.destination,
          outgoingMessage.message,
          attributes,
          sendOptions
        )
    }
  }

  /**
   * Sends a message from the persistence that's due, as the outgoing middleware left it when it was stored. Its
   * classes are restored with this bus' message types where it has them, for transports that don't serialize.
   * @param timeoutMs how long the dispatcher waits for it
   * @throws OutgoingMessageDestinationMissing if it's a reply the persistence returned without its destination
   */
  async sendStoredMessage(
    outgoingMessage: OutgoingMessage,
    timeoutMs: Milliseconds
  ): Promise<void> {
    const message = this.messageSerializer.deserialize(
      this.messageSerializer.serialize(outgoingMessage.message as Message)
    )
    const { attributes, headers } = outgoingMessage
    const dispatch = async (draft: OutgoingDraft): Promise<void> =>
      this.dispatchToTransport(draft, timeoutMs)
    switch (outgoingMessage.kind) {
      case 'send':
        await dispatch({
          kind: 'send',
          message: message as Command,
          attributes,
          headers
        })
        return
      case 'publish':
        await dispatch({
          kind: 'publish',
          message: message as Event,
          attributes,
          headers
        })
        return
      case 'reply':
        if (!outgoingMessage.destination) {
          throw new OutgoingMessageDestinationMissing(
            outgoingMessage.id,
            message.$name
          )
        }
        await dispatch({
          kind: 'reply',
          message,
          destination: outgoingMessage.destination,
          attributes,
          headers
        })
    }
  }
}
