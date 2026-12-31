import {
  Message,
  MessageAttributes,
  MessageDeclaration
} from '@node-ts/bus-messages'
import { ClassConstructor } from '../util'
import { CustomHandler } from './custom-handler'
import { HandlerContext } from './handler-context'

/**
 * Defines the types of messages that the bus can handle
 */
export type MessageBase =
  | Message // For messages that originate inside the app and conform to @node-ts/bus-messages
  | object // For messages that originate from external services where the structure can't be modified

/**
 * Implemented by a class to indicate it acts as a handler for a given message
 */
export interface Handler<
  TMessage extends MessageBase = MessageBase,
  TMessageAttributes extends MessageAttributes = MessageAttributes
> {
  /**
   * The type of message the class handles: a message class, or a definition from `defineCommand` or `defineEvent`.
   * Define it as a getter (`get messageType() { return MyEvent }`) so that `withHandler()` can read it without
   * constructing the handler. A class field is only readable from an instance, so the handler is constructed without
   * its dependencies when it's registered.
   */
  messageType: MessageDeclaration<TMessage & Message>

  /**
   * A function that is called each time a message of `messageType` is received
   * @param message The message read from the bus
   * @param attributes Attributes of the message read from the bus
   * @param context Sends, publishes, fails or returns messages through the bus that received the message
   * @returns Anything. A returned promise is awaited, and the value it resolves to is ignored
   */
  handle(
    message: TMessage,
    attributes: TMessageAttributes,
    context: HandlerContext
  ): unknown
}

/**
 * A function that is called each time a message of the type it's registered for is received
 * @param message The message read from the bus
 * @param attributes Attributes of the message read from the bus
 * @param context Sends, publishes, fails or returns messages through the bus that received the message
 * @returns Anything. A returned promise is awaited, and the value it resolves to is ignored
 * @example
 * const placeOrderHandler: FunctionHandler<PlaceOrder> = async (message, _attributes, ctx) =>
 *   ctx.publish(OrderPlaced({ orderId: message.orderId }))
 */
export type FunctionHandler<
  TMessage,
  TMessageAttributes extends MessageAttributes = MessageAttributes
> = (
  message: TMessage,
  attributes: TMessageAttributes,
  context: HandlerContext
) => unknown

/**
 * What handles a message: a function, or a class that implements `Handler` or `CustomHandler`
 */
export type HandlerDefinition<
  TMessage = any,
  TMessageAttributes extends MessageAttributes = MessageAttributes
> =
  | FunctionHandler<TMessage, TMessageAttributes>
  | ClassConstructor<Handler<MessageBase, TMessageAttributes>>
  | ClassConstructor<CustomHandler<TMessage>>

/**
 * Whether a handler is a class with a `handle` method, which is resolved from a container or constructed, rather than a
 * function. It doesn't need a name, since minifiers remove those of some classes.
 * @internal
 */
export const isClassHandler = (handler: HandlerDefinition): boolean =>
  typeof handler.prototype?.handle === 'function'
