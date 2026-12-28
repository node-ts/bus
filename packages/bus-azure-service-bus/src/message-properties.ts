import type {
  ServiceBusMessage,
  ServiceBusReceivedMessage
} from '@azure/service-bus'
import {
  FAILURE_HEADER,
  TransportHeaderReserved,
  TransportHeaders
} from '@node-ts/bus-core'
import { MessageAttributeMap, MessageAttributes } from '@node-ts/bus-messages'
import { isUtf8 } from 'node:buffer'

/**
 * The application properties of a Service Bus message
 */
export type ApplicationProperties = NonNullable<
  ServiceBusMessage['applicationProperties']
>

/**
 * The application property holding the bus' `messageId`. The native message id is the bus' id for a message as it
 * was sent, but each retry is a copy with its own native id, so the bus' id travels in a property too.
 */
export const MESSAGE_ID_PROPERTY = 'messageId'

/**
 * The application property holding the time the message was sent, as an ISO 8601 string
 */
export const SENT_AT_PROPERTY = 'sentAt'

/**
 * The application property holding how many times handling the message has failed, set on each retry copy
 */
export const FAILED_ATTEMPTS_PROPERTY = 'failedAttempts'

const ATTRIBUTES_PREFIX = 'attributes.'
const STICKY_ATTRIBUTES_PREFIX = 'stickyAttributes.'

/**
 * The application properties Service Bus writes itself on a message it dead-letters
 */
const DEAD_LETTER_PROPERTIES = [
  'DeadLetterReason',
  'DeadLetterErrorDescription'
]

/**
 * The application property names the transport or Service Bus write themselves, which outgoing middleware can't set
 * as headers. `bus-failure` is written on dead-lettered messages.
 */
const RESERVED_HEADERS = new Set([
  MESSAGE_ID_PROPERTY,
  SENT_AT_PROPERTY,
  FAILED_ATTEMPTS_PROPERTY,
  FAILURE_HEADER,
  ...DEAD_LETTER_PROPERTIES
])

/**
 * Checks that no header set by outgoing middleware has a name the transport or Service Bus writes application
 * properties under
 * @param headers the headers set by outgoing middleware
 * @throws TransportHeaderReserved if a header is named `messageId`, `sentAt`, `failedAttempts`, `bus-failure`,
 * `DeadLetterReason` or `DeadLetterErrorDescription`, or starts with `attributes.` or `stickyAttributes.`
 */
export const assertHeadersNotReserved = (headers: TransportHeaders): void => {
  const reservedHeader = Object.keys(headers).find(
    name =>
      RESERVED_HEADERS.has(name) ||
      name.startsWith(ATTRIBUTES_PREFIX) ||
      name.startsWith(STICKY_ATTRIBUTES_PREFIX)
  )
  if (reservedHeader) {
    throw new TransportHeaderReserved(
      reservedHeader,
      'AzureServiceBusTransport'
    )
  }
}

/**
 * Converts the attributes of a message and the headers set by outgoing middleware to Service Bus application
 * properties: each header under its own name, then `attributes.<key>`, `stickyAttributes.<key>`, `messageId` and
 * `sentAt`. Strings, numbers and booleans keep their types; `undefined` values are left out. `correlationId` and
 * `replyTo` are native message fields, so they aren't properties.
 * @param messageAttributes the attributes of the message being sent
 * @param headers the headers set by outgoing middleware
 * @throws TransportHeaderReserved if a header has a name the transport writes itself
 */
export const toApplicationProperties = (
  messageAttributes: MessageAttributes,
  headers: TransportHeaders
): ApplicationProperties => {
  assertHeadersNotReserved(headers)
  const properties: ApplicationProperties = { ...headers }
  const addAttributes = (
    prefix: string,
    attributes: MessageAttributeMap | undefined
  ) =>
    Object.entries(attributes ?? {}).forEach(([key, value]) => {
      if (value !== undefined) {
        properties[`${prefix}${key}`] = value
      }
    })
  addAttributes(ATTRIBUTES_PREFIX, messageAttributes.attributes)
  addAttributes(STICKY_ATTRIBUTES_PREFIX, messageAttributes.stickyAttributes)
  if (messageAttributes.messageId) {
    properties[MESSAGE_ID_PROPERTY] = messageAttributes.messageId
  }
  if (messageAttributes.sentAt) {
    properties[SENT_AT_PROPERTY] = messageAttributes.sentAt
  }
  return properties
}

/**
 * The AMQP type codes of the values the client gives as their bytes that can't be told apart by their length
 */
const ULONG_TYPE_CODE = 0x80
const DECIMAL128_TYPE_CODE = 0x94

/**
 * The most digits a .NET `decimal` has after its point
 */
const MAX_DECIMAL_SCALE = 28

/**
 * Reads the bytes of an AMQP `decimal128`, which Service Bus sends a .NET `decimal` as: a sign bit, an exponent biased
 * by 6176, and in the last 12 bytes a whole number. Service Bus doesn't pack the high bits of the exponent as AMQP
 * says to, but they're the same for every .NET `decimal`, so only its low 7 bits are read.
 * @returns the decimal, or the bytes as base64 if it's outside the range of a .NET `decimal`
 */
const decimalToString = (bytes: Buffer): string => {
  const scale = (6176 % 128) - (bytes[1] >> 1)
  if (scale < 0 || scale > MAX_DECIMAL_SCALE) {
    return bytes.toString('base64')
  }
  const sign = bytes[0] & 0x80 ? '-' : ''
  const digits = BigInt(`0x${bytes.toString('hex', 4)}`)
    .toString()
    .padStart(scale + 1, '0')
  const point = digits.length - scale
  return `${sign}${digits.slice(0, point)}${scale ? `.${digits.slice(point)}` : ''}`
}

/**
 * Writes 16 bytes as a uuid
 */
const uuidToString = (bytes: Buffer): string =>
  bytes
    .toString('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')

/**
 * Whether bytes the client gives are an AMQP `binary` value, which follows its length in the message: 1 byte, or 4
 * for over 255 bytes. No type code of a value with a fixed length is that length, so the two can't be confused.
 */
const isBinary = (bytes: Buffer): boolean => {
  const lengthSize = bytes.length > 255 ? 4 : 1
  return (
    bytes.byteOffset >= lengthSize &&
    Buffer.from(
      bytes.buffer,
      bytes.byteOffset - lengthSize,
      lengthSize
    ).readUIntBE(0, lengthSize) === bytes.length
  )
}

/**
 * Reads a value the client gives as its bytes: a binary id, a 64-bit integer, a uuid or a decimal. The client doesn't
 * say which it was, but the bytes are a view of the message as it arrived. A binary value follows its length there,
 * and is read as text, or as base64 if it isn't UTF-8. Any other follows its AMQP type code. If neither is there, 8
 * bytes are read as a `long` and 16 as a uuid, the likeliest types of their length.
 */
const bytesToString = (bytes: Buffer): string => {
  if (isBinary(bytes)) {
    return bytes.toString(isUtf8(bytes) ? 'utf8' : 'base64')
  }
  const typeCode = new Uint8Array(bytes.buffer)[bytes.byteOffset - 1]
  if (bytes.length === 8) {
    return typeCode === ULONG_TYPE_CODE
      ? bytes.readBigUInt64BE().toString()
      : bytes.readBigInt64BE().toString()
  }
  if (bytes.length === 16) {
    return typeCode === DECIMAL128_TYPE_CODE
      ? decimalToString(bytes)
      : uuidToString(bytes)
  }
  return bytes.toString('base64')
}

/**
 * Converts a property value as the client gives it to one the client can send again, and that reads the same once it
 * has been. Senders on other platforms write types JavaScript has none for, which become strings:
 *
 * - a 64-bit integer the client gives as bytes, a uuid and a decimal, in their usual form
 * - a binary message id or correlation id, as its text, or as base64 if it isn't UTF-8
 * - a number that's `NaN`, or whole and over 2^53, which the client would send as another type or refuse to send
 *
 * A date becomes milliseconds since the epoch, and a described value, such as a .NET `TimeSpan`, what it describes.
 * @param value the value of an application property, or a native message id or correlation id
 */
export const toPropertyValue = (
  value: unknown
): string | number | boolean | null => {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    return Number.isNaN(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))
      ? String(value)
      : value
  }
  if (value instanceof Date) {
    return toPropertyValue(value.getTime())
  }
  if (Buffer.isBuffer(value)) {
    return bytesToString(value)
  }
  if (typeof value === 'object' && 'descriptor' in value && 'value' in value) {
    return toPropertyValue(value.value)
  }
  return JSON.stringify(value)
}

/**
 * Converts the application properties, native message id and correlation id of a received message with
 * `toPropertyValue`, in place. It's done once, before anything reads them, so handlers, middleware and the retry copy
 * all get the same values, on every attempt. Dead-lettering a message doesn't send its properties again, so it keeps
 * the types it has in Service Bus.
 * @param message the message as the client delivered it
 */
export const convertProperties = (message: ServiceBusReceivedMessage): void => {
  message.applicationProperties = Object.fromEntries(
    Object.entries(message.applicationProperties ?? {}).map(([name, value]) => [
      name,
      toPropertyValue(value)
    ])
  )
  message.messageId = toNativeId(message.messageId)
  message.correlationId = toNativeId(message.correlationId)
}

const toNativeId = (
  id: ServiceBusReceivedMessage['messageId']
): string | undefined => toPropertyValue(id)?.toString()

/**
 * Reads the bus' attributes of a received message from its native fields and application properties
 * @param message the message as Service Bus delivered it
 */
export const toMessageAttributes = (
  message: Pick<
    ServiceBusReceivedMessage,
    'applicationProperties' | 'correlationId' | 'replyTo'
  >
): MessageAttributes => {
  const properties = message.applicationProperties ?? {}
  const attributes: MessageAttributeMap = {}
  const stickyAttributes: MessageAttributeMap = {}
  Object.entries(properties).forEach(([name, value]) => {
    if (name.startsWith(ATTRIBUTES_PREFIX)) {
      attributes[name.slice(ATTRIBUTES_PREFIX.length)] =
        toPropertyValue(value) ?? undefined
    } else if (name.startsWith(STICKY_ATTRIBUTES_PREFIX)) {
      stickyAttributes[name.slice(STICKY_ATTRIBUTES_PREFIX.length)] =
        toPropertyValue(value) ?? undefined
    }
  })
  const messageAttributes: MessageAttributes = { attributes, stickyAttributes }
  if (message.correlationId !== undefined && message.correlationId !== null) {
    messageAttributes.correlationId = message.correlationId.toString()
  }
  if (message.replyTo) {
    messageAttributes.replyTo = message.replyTo
  }
  const messageId = properties[MESSAGE_ID_PROPERTY]
  if (typeof messageId === 'string') {
    messageAttributes.messageId = messageId
  }
  const sentAt = properties[SENT_AT_PROPERTY]
  if (typeof sentAt === 'string') {
    messageAttributes.sentAt = sentAt
  }
  return messageAttributes
}

/**
 * Reads how many times handling a received message has failed from its `failedAttempts` application property,
 * which each retry copy carries. Service Bus' own delivery count isn't used, since a message that's released at
 * shutdown is delivered again without having failed.
 * @param message the message as Service Bus delivered it
 * @returns the count, or 0 for a message that hasn't been retried
 */
export const toFailedAttempts = (
  message: Pick<ServiceBusReceivedMessage, 'applicationProperties'>
): number => {
  const failedAttempts = Number(
    message.applicationProperties?.[FAILED_ATTEMPTS_PROPERTY]
  )
  return Number.isInteger(failedAttempts) && failedAttempts > 0
    ? failedAttempts
    : 0
}
