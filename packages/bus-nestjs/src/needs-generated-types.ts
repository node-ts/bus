import {
  ClassConstructor,
  HandlerContext,
  UnknownRegistration,
  UnrestoredHandled
} from '@node-ts/bus-core'
import { MessageDeclaration } from '@node-ts/bus-messages'

/**
 * `unknown` when there are no unrestored fields, and otherwise a type naming them and the fix, which nothing matches,
 * so the compiler reports it
 */
export type NeedsGeneratedTypes<TFields> = [TFields] extends [never]
  ? unknown
  : [TFields] extends [UnknownRegistration]
    ? {
        "Can't tell which message this handles. Declare a function handler with handlerFor(Message, handler), and don't widen the type of a handler or workflow": TFields
      }
    : {
        "JSON can't restore these fields. Pass generated message types to the bus with withMessageTypes() and set generatedTypes: true here, or use JSON types such as an ISO string": TFields
      }

/**
 * A class `@BusHandler()` can decorate. Internal, like the rest of this file: it isn't exported from the package.
 */
export type HandlerClass = ClassConstructor<{
  messageType: MessageDeclaration<any>
  handle(message: any, attributes: any, context: HandlerContext): unknown
}>

/**
 * What JSON can't restore in what a class handler handles, or `never`. The message is inferred from the class, since
 * inferring it as `withHandler()` does only works in a list of handlers.
 */
export type UnrestoredByClass<THandler> = UnrestoredHandled<
  THandler extends ClassConstructor<{
    messageType: MessageDeclaration<infer TMessage>
    handle: infer THandle
  }>
    ? TMessage | THandle
    : unknown
>
