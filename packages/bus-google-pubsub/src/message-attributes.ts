import {
  FAILURE_HEADER,
  TransportHeaderReserved,
  TransportHeaders
} from '@node-ts/bus-core'
import { MessageAttributeMap, MessageAttributes } from '@node-ts/bus-messages'
import { GooglePubSubAttributesInvalid } from './error'

/**
 * The attributes of a Pub/Sub message, which are all text
 */
export type NativeAttributes = Record<string, string>

/**
 * How many times handling the message failed, on each copy that's a retry
 */
export const FAILED_ATTEMPTS_ATTRIBUTE = 'bus-failed-attempts'

/**
 * How many deliveries before this copy was made ended without the message being settled
 */
export const ABANDONED_DELIVERIES_ATTRIBUTE = 'bus-abandoned-deliveries'

/**
 * When the copy may be handled, in milliseconds since the epoch
 */
export const DUE_AT_ATTRIBUTE = 'bus-due-at'

const COPY_ATTRIBUTES = [
  FAILED_ATTEMPTS_ATTRIBUTE,
  ABANDONED_DELIVERIES_ATTRIBUTE,
  DUE_AT_ATTRIBUTE
]

/**
 * What the attributes begin with that Pub/Sub adds to a message it dead-letters
 */
const DEAD_LETTER_PREFIX = 'CloudPubSubDeadLetter'

/**
 * The most bytes the value of an attribute can have
 */
export const MAX_VALUE_BYTES = 1_024

/**
 * The least bytes a part has that others follow. A character has up to 4, and is never split.
 */
export const MIN_FULL_PART_BYTES = MAX_VALUE_BYTES - 3

const PART_NAME = /\.part\d+$/

const TEXT_ATTRIBUTES = [
  'messageId',
  'correlationId',
  'sentAt',
  'replyTo'
] as const

const MAP_ATTRIBUTES = ['attributes', 'stickyAttributes'] as const

const RESERVED_NAMES = new Set<string>([
  ...TEXT_ATTRIBUTES,
  ...MAP_ATTRIBUTES,
  ...COPY_ATTRIBUTES,
  FAILURE_HEADER
])

const isReserved = (name: string): boolean =>
  RESERVED_NAMES.has(name) ||
  name.startsWith('goog') ||
  name.startsWith(DEAD_LETTER_PREFIX) ||
  PART_NAME.test(name)

/**
 * Writes the attributes of a message and the headers set by outgoing middleware as Pub/Sub attributes. Values can still be
 * longer than Pub/Sub allows: `splitAttributes` is what's sent.
 * @throws TransportHeaderReserved if a header has a name that the transport or Pub/Sub uses
 */
export const toNativeAttributes = (
  messageAttributes: MessageAttributes,
  headers: TransportHeaders
): NativeAttributes => {
  const reserved = Object.keys(headers).find(isReserved)
  if (reserved !== undefined) {
    throw new TransportHeaderReserved(reserved, 'GooglePubSubTransport')
  }
  const entries: [string, string][] = Object.entries(headers).map(
    ([name, value]) => [name, String(value)]
  )
  for (const name of TEXT_ATTRIBUTES) {
    const value = messageAttributes[name]
    if (value !== undefined && value !== null) {
      entries.push([name, String(value)])
    }
  }
  for (const name of MAP_ATTRIBUTES) {
    const map = messageAttributes[name]
    if (map && Object.keys(map).length) {
      entries.push([name, JSON.stringify(map)])
    }
  }
  return Object.fromEntries(entries)
}

/**
 * Reads the bus' attributes of a received message
 * @param attributes the message's attributes, once `joinAttributes` has put them together
 * @throws GooglePubSubAttributesInvalid if `attributes` or `stickyAttributes` isn't a JSON object
 */
export const toMessageAttributes = (
  attributes: NativeAttributes
): MessageAttributes => {
  const messageAttributes: MessageAttributes = {
    attributes: parseMap(attributes, 'attributes'),
    stickyAttributes: parseMap(attributes, 'stickyAttributes')
  }
  for (const name of TEXT_ATTRIBUTES) {
    if (attributes[name] !== undefined) {
      messageAttributes[name] = attributes[name]
    }
  }
  return messageAttributes
}

const parseMap = (
  attributes: NativeAttributes,
  name: (typeof MAP_ATTRIBUTES)[number]
): MessageAttributeMap => {
  if (attributes[name] === undefined) {
    return {}
  }
  let map: unknown
  try {
    map = JSON.parse(attributes[name])
  } catch {
    // Its error quotes the text
  }
  if (typeof map !== 'object' || map === null || Array.isArray(map)) {
    throw new GooglePubSubAttributesInvalid(name)
  }
  return map as MessageAttributeMap
}

/**
 * Leaves out what belongs to one copy of a message, for the next one: its counts, its failure, and what Pub/Sub added when
 * it dead-lettered it
 */
export const withoutCopyAttributes = (
  attributes: NativeAttributes
): NativeAttributes =>
  Object.fromEntries(
    Object.entries(attributes).filter(
      ([name]) =>
        !COPY_ATTRIBUTES.includes(name) &&
        name !== FAILURE_HEADER &&
        !name.startsWith(DEAD_LETTER_PREFIX)
    )
  )

/**
 * Splits text into parts that each fit in an attribute, between characters
 */
const splitValue = (value: string): string[] => {
  const bytes = Buffer.from(value)
  if (bytes.length <= MAX_VALUE_BYTES) {
    return [value]
  }
  const parts: string[] = []
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + MAX_VALUE_BYTES, bytes.length)
    // All but the first byte of a character begin with the bits 10
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
      end--
    }
    parts.push(bytes.toString('utf8', start, end))
    start = end
  }
  return parts
}

/**
 * Splits each value that's longer than Pub/Sub allows into several attributes: `name`, `name.part1`, `name.part2` and so
 * on
 */
export const splitAttributes = (
  attributes: NativeAttributes
): NativeAttributes =>
  Object.fromEntries(
    Object.entries(attributes).flatMap(([name, value]) =>
      splitValue(value).map((part, index): [string, string] => [
        index ? `${name}.part${index}` : name,
        part
      ])
    )
  )

/**
 * Puts the values that `splitAttributes` split back together. An attribute of another sender that only has such a name is
 * left as it is, since the one before it isn't full.
 */
export const joinAttributes = (native: NativeAttributes): NativeAttributes => {
  const joined = new Map(Object.entries(native))
  for (const [name, first] of Object.entries(native)) {
    if (PART_NAME.test(name)) {
      continue
    }
    let part = first
    let value = first
    for (
      let index = 1;
      Buffer.byteLength(part) >= MIN_FULL_PART_BYTES &&
      Object.hasOwn(native, `${name}.part${index}`);
      index++
    ) {
      part = native[`${name}.part${index}`]
      value += part
      joined.delete(`${name}.part${index}`)
    }
    joined.set(name, value)
  }
  return Object.fromEntries(joined)
}
