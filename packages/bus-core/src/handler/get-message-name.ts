import { MessageDeclaration } from '@node-ts/bus-messages'
import { MessageNameInherited, MessageNameMissing } from './error'

/**
 * Gets the name messages of a type are routed by, from its class or definition, so a constructor with required
 * arguments or side effects isn't run. Internal: it isn't exported from the package.
 * @param messageType the message class or definition
 * @returns its `NAME`
 * @throws MessageNameMissing if it has no static `NAME`, or is `undefined`
 * @throws MessageNameInherited if it's a class that only has the `NAME` of the class it extends
 */
export const getMessageName = (
  messageType: MessageDeclaration<any>
): string => {
  // undefined at runtime when a circular import hasn't finished loading the message's module
  if ((messageType as unknown) === undefined || messageType === null) {
    throw new MessageNameMissing(messageType)
  }
  const messageName: unknown = messageType.NAME
  if (typeof messageName !== 'string' || !messageName) {
    throw new MessageNameMissing(messageType)
  }
  // A subclass without its own NAME would be routed by its parent's name, so its own messages would never arrive
  const isClass = messageType.prototype !== undefined
  if (isClass && !Object.hasOwn(messageType, 'NAME')) {
    throw new MessageNameInherited(messageType, messageName)
  }
  return messageName
}
