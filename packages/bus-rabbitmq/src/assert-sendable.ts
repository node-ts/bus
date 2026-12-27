import { MessageNotSendable, TransportHeaders } from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { Options } from 'amqplib'
import { MAX_SENT_HEADERS, sizeOfHeaders } from './headers-size'

/**
 * The most bytes AMQP allows for the name of a header, or a property such as `correlationId`
 */
const MAX_SHORT_STRING_BYTES = 255

/**
 * The lowest whole number AMQP has a type for. amqplib writes one that's too high as a double, but throws for one
 * that's too low.
 */
const LOWEST_NUMBER = -(2 ** 63)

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

const isShortString = (value: string): boolean =>
  Buffer.byteLength(value) <= MAX_SHORT_STRING_BYTES

/**
 * Describes the attribute or header that takes the most room, which is usually the one to fix
 */
const describeLargest = (
  { attributes, stickyAttributes }: MessageAttributes,
  nativeHeaders: TransportHeaders
): string => {
  const [largest] = [
    ...Object.entries(attributes ?? {}).map(
      ([name, value]) => [`attribute ${quote(name)}`, name, value] as const
    ),
    ...Object.entries(stickyAttributes ?? {}).map(
      ([name, value]) =>
        [`sticky attribute ${quote(name)}`, name, value] as const
    ),
    ...Object.entries(nativeHeaders).map(
      ([name, value]) => [`header ${quote(name)}`, name, value] as const
    )
  ]
    .map(([description, name, value]) => ({
      description,
      size: (JSON.stringify({ [name]: value }) ?? '').length
    }))
    .sort((a, b) => b.size - a.size)
  return largest ? `. The largest is its ${largest.description}` : ''
}

/**
 * Finds what RabbitMQ, or amqplib, refuses about a message
 * @returns what's wrong with it, or `undefined`
 */
const findProblem = (
  { correlationId, messageId, replyTo, headers }: Options.Publish,
  attributes: MessageAttributes,
  nativeHeaders: TransportHeaders
): string | undefined => {
  for (const [name, value] of Object.entries({
    correlationId,
    messageId,
    replyTo
  })) {
    if (
      value !== undefined &&
      value !== null &&
      !(typeof value === 'string' && isShortString(value))
    ) {
      return `its ${name} isn't text of up to ${MAX_SHORT_STRING_BYTES} bytes, which is all RabbitMQ allows`
    }
  }
  for (const [name, value] of Object.entries(nativeHeaders)) {
    if (!isShortString(name)) {
      return `the name of its header ${quote(name)} is over ${MAX_SHORT_STRING_BYTES} bytes, which is the most RabbitMQ allows`
    }
    if (
      typeof value === 'number' &&
      (!Number.isFinite(value) || value < LOWEST_NUMBER)
    ) {
      return `its header ${quote(name)} is a number RabbitMQ can't store, such as NaN, Infinity or one under -2^63`
    }
  }
  const size = sizeOfHeaders(headers as Record<string, unknown>)
  return size > MAX_SENT_HEADERS
    ? `its headers, with its attributes, take ${size} bytes, and the most is ${MAX_SENT_HEADERS}${describeLargest(attributes, nativeHeaders)}`
    : undefined
}

/**
 * Checks RabbitMQ accepts the properties and headers of a message, so that one it always refuses isn't stored and
 * retried for ever. The body isn't checked, since its limit is a setting of the broker.
 * @param messageName the `$name` of the message
 * @param options what the message is published with
 * @param attributes the attributes `options` were written from, to name the one at fault
 * @param nativeHeaders the headers from outgoing middleware that are in `options`
 * @throws MessageNotSendable if they can't be sent
 */
export const assertOptionsSendable = (
  messageName: string,
  options: Options.Publish,
  attributes: MessageAttributes,
  nativeHeaders: TransportHeaders
): void => {
  const problem = findProblem(options, attributes, nativeHeaders)
  if (problem) {
    throw new MessageNotSendable(messageName, 'RabbitMqTransport', problem)
  }
}
