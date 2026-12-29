import { Message, MessageTypes } from '@node-ts/bus-messages'
import { HandlerRegistry } from '../handler'
import { ClassConstructor } from '../util'
import { ReceivedMessageInvalid } from './error'
import { JsonSerializer } from './json-serializer'
import { MessageSerializer } from './message-serializer'
import { Serializer } from './serializer'

/**
 * Parses a message, leaving out the error of `JSON.parse`, which quotes the message
 */
const parseMessage = (serializedMessage: string): Message => {
  let message: unknown
  try {
    message = JSON.parse(serializedMessage)
  } catch {
    throw new ReceivedMessageInvalid("its body isn't JSON")
  }
  if (typeof message !== 'object' || message === null) {
    throw new ReceivedMessageInvalid("its body is JSON, but isn't an object")
  }
  return message as Message
}

/** For a message with a schema, which is given what JSON leaves, such as an ISO string */
const NO_MESSAGE_TYPES: MessageTypes = { messages: {}, types: {} }

/**
 * The `MessageSerializer` of a bus, which reads each message with the serializer the bus is configured with, as the class
 * of the handler registered for it. Each bus has its own, with its handlers and message types.
 * @internal
 */
export class DefaultMessageSerializer implements MessageSerializer {
  /**
   * @param serializer the serializer the bus is configured with
   * @param handlerRegistry the handlers of the bus, which give the class of each message
   * @param messageTypes the message types the bus is configured with
   */
  constructor(
    private readonly serializer: Serializer,
    private readonly handlerRegistry: HandlerRegistry,
    private readonly messageTypes: MessageTypes
  ) {}

  serialize(message: Message): string {
    return this.serializer.serialize(message)
  }

  /**
   * Parses a message. A message that has a handler registered is created from its message class, or as a
   * plain object for a message declared with `defineCommand` or `defineEvent`. With the default `JsonSerializer`, a
   * message without one, such as one handled by a custom handler, is still restored as a plain object when the
   * bus' message types have it, e.g. for a message declared as an interface. A custom serializer only gets the
   * messages that have a handler, since it may not use message types. For a message with a schema it's given no message
   * types, since the schema restores the message and expects it as it was sent.
   * @param serializedMessage the message as it was received
   * @returns the message
   * @throws ReceivedMessageInvalid if it isn't JSON, or is a JSON value that isn't an object
   */
  deserialize(serializedMessage: string): Message {
    const naiveDeserializedMessage = parseMessage(serializedMessage)
    const messageName = naiveDeserializedMessage.$name
    const messageType =
      this.handlerRegistry.getMessageConstructor(messageName) ??
      this.registeredPlainType(messageName)

    return (
      !!messageType
        ? this.serializer.deserialize(
            serializedMessage,
            messageType,
            this.handlerRegistry.getMessageSchema(messageName)
              ? NO_MESSAGE_TYPES
              : this.messageTypes
          )
        : naiveDeserializedMessage
    ) as Message
  }

  /**
   * `Object`, so the message is restored as a plain object, when the default serializer is used and its
   * `$name` is in the bus' message types but has no handler
   */
  private registeredPlainType(
    messageName: unknown
  ): ClassConstructor<object> | undefined {
    return this.serializer instanceof JsonSerializer &&
      typeof messageName === 'string' &&
      Object.hasOwn(this.messageTypes.messages, messageName)
      ? Object
      : undefined
  }
}
