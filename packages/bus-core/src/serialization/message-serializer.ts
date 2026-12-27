import { Message } from '@node-ts/bus-messages'

/**
 * Writes and reads messages for a transport or receiver. The bus gives each its own, which uses the bus' serializer,
 * handlers and message types, so that dates and classes in the messages it reads are restored.
 * @example
 * // A fake, to test a transport without a bus
 * transport.prepare({
 *   loggerFactory: () => logger,
 *   messageSerializer: {
 *     serialize: message => JSON.stringify(message),
 *     deserialize: body => JSON.parse(body)
 *   }
 * })
 */
export interface MessageSerializer {
  /**
   * Writes a message as text
   * @param message the message to send
   * @returns the body to send it with
   */
  serialize(message: Message): string

  /**
   * Parses a message, and restores the types in it that the bus has message types for
   * @param serializedMessage the body of the message as it was received
   * @returns the message
   * @throws the parser's error if the body can't be parsed, which it can't be however often it's delivered
   */
  deserialize(serializedMessage: string): Message
}
