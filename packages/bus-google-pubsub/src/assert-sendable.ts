import { MessageNotSendable } from '@node-ts/bus-core'
import { NativeAttributes } from './message-attributes'

/**
 * The most attributes a message can have
 */
export const MAX_ATTRIBUTES = 100

/**
 * The most attributes a message is sent with. The others are for what a retry or a dead letter adds: three counts, and the
 * parts of a failure.
 */
const MAX_SENT_ATTRIBUTES = 88

/**
 * The most bytes the name of an attribute can have
 */
const MAX_NAME_BYTES = 256

/**
 * The most bytes a request can have. A message is always published in one of its own.
 */
export const MAX_MESSAGE_BYTES = 10_000_000

/**
 * The most bytes a message is sent with, for the same reason
 */
const MAX_SENT_BYTES = 9_980_000

/**
 * What an attribute takes in a request besides its name and value, at the most
 */
const ATTRIBUTE_OVERHEAD_BYTES = 12

const MAX_QUOTED_LENGTH = 100

/**
 * Quotes a name for an error. Whoever sent the message being handled may have chosen it.
 */
const quote = (name: string): string =>
  JSON.stringify(
    name.length > MAX_QUOTED_LENGTH
      ? `${name.slice(0, MAX_QUOTED_LENGTH)}…`
      : name
  )

const describeAttribute = (name: string): string =>
  [
    'messageId',
    'correlationId',
    'sentAt',
    'replyTo',
    'attributes',
    'stickyAttributes'
  ].includes(name.replace(/\.part\d+$/, ''))
    ? `its ${name.replace(/\.part\d+$/, '')}`
    : `its header ${quote(name)}`

/**
 * Works out how many bytes a message takes in a request, and never too few
 */
export const sizeOfMessage = (
  data: Uint8Array,
  attributes: NativeAttributes
): number =>
  Object.entries(attributes).reduce(
    (size, [name, value]) =>
      size +
      Buffer.byteLength(name) +
      Buffer.byteLength(value) +
      ATTRIBUTE_OVERHEAD_BYTES,
    data.length
  )

const findProblem = (
  data: Uint8Array,
  attributes: NativeAttributes
): string | undefined => {
  const entries = Object.entries(attributes)
  for (const [name, value] of entries) {
    if (!name) {
      return 'one of its headers has no name'
    }
    const size = Buffer.byteLength(name)
    if (size > MAX_NAME_BYTES) {
      return `the name of ${describeAttribute(name)} is ${size} bytes, and the most Pub/Sub allows is ${MAX_NAME_BYTES}`
    }
    if (!name.isWellFormed() || !value.isWellFormed()) {
      return `${describeAttribute(name)} has half of a surrogate pair, which isn't text that Pub/Sub can store`
    }
  }
  if (entries.length > MAX_SENT_ATTRIBUTES) {
    return `its attributes and headers take ${entries.length} Pub/Sub attributes, with one for each 1,024 bytes of a value, and the most is ${MAX_SENT_ATTRIBUTES}`
  }
  const size = sizeOfMessage(data, attributes)
  return size > MAX_SENT_BYTES
    ? `it's ${size} bytes with its attributes, and the most is ${MAX_SENT_BYTES}`
    : undefined
}

/**
 * Checks what Pub/Sub refuses about a message however often it's sent, with room for what a retry and a dead letter add
 * @param messageName the `$name` of the message
 * @param data its body
 * @param attributes its attributes, as `splitAttributes` leaves them
 * @throws MessageNotSendable if it can't be sent
 */
export const assertMessageSendable = (
  messageName: string,
  data: Uint8Array,
  attributes: NativeAttributes
): void => {
  const problem = findProblem(data, attributes)
  if (problem) {
    throw new MessageNotSendable(messageName, 'GooglePubSubTransport', problem)
  }
}
