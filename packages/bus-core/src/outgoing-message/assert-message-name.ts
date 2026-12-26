import { Message } from '@node-ts/bus-messages'
import { MessageNameMismatch } from '../handler/error'

/**
 * Checks the class of an outgoing message, if it has one, declares the message's `$name` as its static `NAME`, the
 * same way for the bus and the fake contexts of the test helpers. A received message can't show a mismatch: its class
 * is found by looking its `$name` up among the `NAME`s of the handled classes.
 *
 * Plain objects, including the messages of `defineCommand` and `defineEvent`, have no `NAME` to check, and nor does a
 * class that inherits its parent's, which can be sent but which a handler can't be registered for. Internal: it isn't
 * exported from the package.
 * @param message the message being sent, published or replied with
 * @throws MessageNameMismatch if its class' own `NAME` isn't its `$name`
 */
export const assertMessageName = (message: Message): void => {
  // Not message.constructor, which could be one of the message's own fields
  const messageType: unknown = Object.getPrototypeOf(message)?.constructor
  if (
    typeof messageType !== 'function' ||
    !Object.hasOwn(messageType, 'NAME')
  ) {
    return
  }
  const { NAME } = messageType as unknown as { NAME: unknown }
  if (typeof NAME === 'string' && NAME !== message.$name) {
    throw new MessageNameMismatch(messageType, NAME, message.$name)
  }
}
