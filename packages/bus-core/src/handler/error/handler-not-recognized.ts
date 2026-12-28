import { inspect } from '../../util/node-builtins'
import { isClass } from '../is-class'

const describe = (
  handler: unknown,
  messageName: string | undefined
): { message: string; help: string } => {
  const target = messageName ? ` for ${messageName}` : ''
  if (handler === undefined || handler === null) {
    return {
      message: `The handler${target} is ${String(handler)}, so the bus has nothing to call`,
      help:
        'This is usually a circular import: the module that declares the handler was still loading when the bus was' +
        ' configured, so its export was undefined. Move the handler into a module that nothing it imports depends on.'
    }
  }
  if (Array.isArray(handler)) {
    return {
      message: `The handler${target} is an array, which is neither a function nor a handler class`,
      help: 'Pass each handler as its own argument, by spreading the array: withHandler(...handlers).'
    }
  }
  if (typeof handler !== 'function') {
    const className = (handler as object).constructor?.name
    const isInstance =
      typeof handler === 'object' && !!className && className !== 'Object'
    return {
      message: `The handler${target} is ${isInstance ? `an instance of ${className}` : inspect(handler, { depth: 0 })}, which is neither a function nor a handler class`,
      help: isInstance
        ? `Pass the class ${className} itself. The bus constructs it, or resolves it from the container, for each message.`
        : 'Pass what handlerFor(Message, handler) returns, or a class that implements Handler.'
    }
  }
  if (typeof handler.prototype?.handle === 'function') {
    return {
      message: `The handler class${target} has no name, so the bus can't tell it from a function`,
      help: 'Give the class a name, such as `class PlaceOrderHandler implements Handler<PlaceOrder>`.'
    }
  }
  const name = handler.name || 'The handler'
  if (isClass(handler)) {
    const isStatic =
      typeof (handler as { handle?: unknown }).handle === 'function'
    return {
      message: `${name}${target} is a class with no handle() method, so the bus would never call it`,
      help: isStatic
        ? `Remove \`static\` from ${name}.handle: the bus calls it on an instance of the class.`
        : `Declare \`handle(message, attributes, ctx)\` as a method of ${name}, not as a property holding an arrow` +
          ' function: the bus reads it from the class without constructing it, so properties are never set.'
    }
  }
  return {
    message: `${name} is a function, so the bus can't tell which messages it handles`,
    help: `Declare the message it handles with handlerFor(Message, ${handler.name || 'handler'}), and pass what that returns. If it's a class compiled to ES5, declare \`handle\` as a method of it instead.`
  }
}

/**
 * Thrown when `withHandler()` or `withCustomHandler()` is given something the bus could never call to handle a message:
 * a class with no `handle` method, such as one that holds an arrow function in a `handle` property, a class with no
 * name, an instance of a handler class, a function with no message type, or `undefined` because of a circular import
 */
export class HandlerNotRecognized extends Error {
  readonly help: string

  /**
   * @param handler what was given as the handler
   * @param messageName the `NAME` of the message it was declared for, if it was declared with `handlerFor`
   */
  constructor(
    readonly handler: unknown,
    readonly messageName?: string
  ) {
    const { message, help } = describe(handler, messageName)
    super(message)
    this.help = help

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
