import { Message } from '@node-ts/bus-messages'
import { IncomingContext } from './incoming-context'

/**
 * The context a `handler` middleware gets each time a handler or workflow handler is called for a message. The
 * middleware runs inside the outbox the message's handlers share, so its sends and publishes are buffered with
 * theirs and dropped if any of them fails. With `withOutbox()`, its `transaction` is the message's transaction.
 * @example
 * const logHandlers: Middleware<HandlerInvocationContext> = async (context, next) => {
 *   console.log(`${context.handlerName} is handling ${context.message.$name}`)
 *   await next()
 * }
 */
export interface HandlerInvocationContext extends IncomingContext {
  /**
   * The message the handler gets. If it's declared with a schema, that's the schema's output, and
   * `transportMessage.domainMessage` is the message as it was received.
   */
  readonly message: Message

  /**
   * The name of the handler: the class name of a class handler, the name of a workflow, or the name of a function
   * handler. A function handler without a name, such as an inline arrow function, is `'anonymous'`.
   */
  readonly handlerName: string
}
