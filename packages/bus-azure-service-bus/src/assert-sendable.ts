import type { ServiceBusMessage } from '@azure/service-bus'
import { MessageNotSendable } from '@node-ts/bus-core'
import { ApplicationProperties } from './message-properties'

/**
 * The most bytes a text property can have, and its name can have
 */
const MAX_PROPERTY_BYTES = 32_767

/**
 * The most characters a message id can have
 */
const MAX_MESSAGE_ID_LENGTH = 128

/**
 * The most bytes the properties of a message can take when it's sent. Service Bus allows 64 KB, and the other 8 KB is
 * room for the failure written when it's dead-lettered. Without it, a message could be sent that can't be.
 */
export const MAX_SENT_PROPERTIES_BYTES = 57_344

/**
 * The size of a number, boolean or date, which is also what each property is counted to take besides its name and value
 */
const FIXED_BYTES = 8

/**
 * The client writes whole numbers as 64-bit integers, and throws for one that doesn't fit
 */
const WHOLE_NUMBER_LIMITS = { above: -(2 ** 63), below: 2 ** 64 }

const MAX_QUOTED_LENGTH = 100

/**
 * Quotes a name for an error. Whoever sent the message being handled may have chosen it, so it's shortened, and
 * anything that isn't printable is escaped.
 */
const quote = (name: string): string =>
  JSON.stringify(
    name.length > MAX_QUOTED_LENGTH
      ? `${name.slice(0, MAX_QUOTED_LENGTH)}…`
      : name
  )

/**
 * Describes an application property as what the bus wrote it from
 */
const describeProperty = (name: string): string => {
  if (name.startsWith('stickyAttributes.')) {
    return `its sticky attribute ${quote(name.slice('stickyAttributes.'.length))}`
  }
  if (name.startsWith('attributes.')) {
    return `its attribute ${quote(name.slice('attributes.'.length))}`
  }
  return ['messageId', 'sentAt', 'correlationId', 'replyTo'].includes(name)
    ? `its ${name}`
    : `its header ${quote(name)}`
}

/**
 * The size of the value of a property once the message has been received. A whole number over 2^53 is then text, since a
 * JavaScript number can't hold each one, and a retry sends it as that.
 */
const sizeOfValue = (value: unknown): number => {
  if (typeof value === 'string') {
    return Buffer.byteLength(value)
  }
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value)
    ? String(BigInt(value)).length
    : FIXED_BYTES
}

/**
 * Checks what Service Bus, or its client, refuses about the name and value of an application property
 * @returns what's wrong with it, or `undefined`
 */
const findPropertyProblem = (
  name: string,
  value: ApplicationProperties[string]
): string | undefined => {
  const nameSize = Buffer.byteLength(name)
  if (nameSize > MAX_PROPERTY_BYTES) {
    return `the name of ${describeProperty(name)} is ${nameSize} bytes, and the most Service Bus allows is ${MAX_PROPERTY_BYTES}`
  }
  if (typeof value === 'string') {
    const size = Buffer.byteLength(value)
    return size > MAX_PROPERTY_BYTES
      ? `${describeProperty(name)} is ${size} bytes, and the most Service Bus allows is ${MAX_PROPERTY_BYTES}`
      : undefined
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) &&
      (value <= WHOLE_NUMBER_LIMITS.above || value >= WHOLE_NUMBER_LIMITS.below)
      ? `${describeProperty(name)} is a whole number that doesn't fit in 64 bits, so Service Bus can't store it`
      : undefined
  }
  // The types don't allow null or a date, but both are sent
  return typeof value === 'boolean' ||
    value === undefined ||
    value === null ||
    value instanceof Date
    ? undefined
    : `${describeProperty(name)} isn't a string, number or boolean, which are all Service Bus can store`
}

const findIdProblem = (
  name: string,
  id: ServiceBusMessage['messageId']
): string | undefined =>
  id === undefined || typeof id === 'string' || typeof id === 'number'
    ? undefined
    : `its ${name} isn't text`

/**
 * Finds what Service Bus, or its client, refuses about a message
 * @returns what's wrong with it, or `undefined`
 */
const findProblem = (
  messageName: string,
  {
    messageId,
    correlationId,
    replyTo,
    applicationProperties = {}
  }: Omit<ServiceBusMessage, 'body'>
): string | undefined => {
  const idProblem =
    findIdProblem('messageId', messageId) ??
    findIdProblem('correlationId', correlationId)
  if (idProblem) {
    return idProblem
  }
  if (
    typeof messageId === 'string' &&
    messageId.length > MAX_MESSAGE_ID_LENGTH
  ) {
    return `its messageId is ${messageId.length} characters, and the most Service Bus allows is ${MAX_MESSAGE_ID_LENGTH}`
  }

  let total = Buffer.byteLength(messageName) + FIXED_BYTES
  let largest = { name: '', size: 0 }
  const add = (name: string, value: unknown) => {
    const size = Buffer.byteLength(name) + sizeOfValue(value) + FIXED_BYTES
    total += size
    if (size > largest.size) {
      largest = { name, size }
    }
  }
  for (const [name, value] of Object.entries(applicationProperties)) {
    const problem = findPropertyProblem(name, value)
    if (problem) {
      return problem
    }
    add(name, value)
  }
  for (const [name, value] of Object.entries({
    messageId,
    correlationId,
    replyTo
  })) {
    if (value !== undefined) {
      add(name, value)
    }
  }
  return total > MAX_SENT_PROPERTIES_BYTES
    ? `its properties take ${total} bytes, and the most is ${MAX_SENT_PROPERTIES_BYTES}. The largest is ${describeProperty(largest.name)}`
    : undefined
}

/**
 * Checks Service Bus accepts the properties of a message, so that one it always refuses isn't stored and retried for
 * ever. The size of the whole message isn't checked, since its limit depends on the namespace.
 * @param messageName the `$name` of the message
 * @param properties its application properties and native fields
 * @throws MessageNotSendable if they can't be sent
 */
export const assertPropertiesSendable = (
  messageName: string,
  properties: Omit<ServiceBusMessage, 'body'>
): void => {
  const problem = findProblem(messageName, properties)
  if (problem) {
    throw new MessageNotSendable(
      messageName,
      'AzureServiceBusTransport',
      problem
    )
  }
}
