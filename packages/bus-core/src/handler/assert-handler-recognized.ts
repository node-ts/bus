import { HandlerNotRecognized } from './error'
import { HandlerDefinition, isClassHandler } from './handler'
import { isClass } from './is-class'

/**
 * Checks the bus can call a handler, without constructing it. A class has to have a `handle` method on its
 * prototype, or one of the classes it extends does: the bus would call any other class as a function, which throws
 * for every message. Internal: it isn't exported from the package.
 * @param handler a function, or a class with a `handle` method
 * @param messageName the `NAME` of the message it's declared for, if it's declared with `handlerFor`
 * @throws HandlerNotRecognized if it's neither
 */
export const assertHandlerRecognized = (
  handler: HandlerDefinition,
  messageName?: string
): void => {
  // Typed as a handler, but checked as anything: a class with an arrow function property compiles as one
  if (typeof handler === 'function') {
    const isHandlerClass =
      typeof handler.prototype?.handle === 'function' && isClassHandler(handler)
    const isFunction = !isClass(handler) && !handler.prototype?.handle
    if (isHandlerClass || isFunction) {
      return
    }
  }
  throw new HandlerNotRecognized(handler, messageName)
}

/**
 * Checks what `withHandler()` is given is a class with a `handle` method, or a message type and its handler as
 * `handlerFor` declares them. Internal: it isn't exported from the package.
 * @param handler what `withHandler()` was given
 * @throws HandlerNotRecognized if it's neither
 */
export const assertRegistrationRecognized = (handler: unknown): void => {
  if (
    typeof handler === 'object' &&
    handler !== null &&
    'messageHandler' in handler
  ) {
    const { messageHandler, messageType } = handler as {
      messageHandler: HandlerDefinition
      messageType: { NAME?: string } | undefined
    }
    assertHandlerRecognized(messageHandler, messageType?.NAME)
    return
  }
  // A function on its own doesn't say which messages it handles
  if (
    typeof handler !== 'function' ||
    typeof handler.prototype?.handle !== 'function'
  ) {
    throw new HandlerNotRecognized(handler)
  }
  assertHandlerRecognized(handler as HandlerDefinition)
}
