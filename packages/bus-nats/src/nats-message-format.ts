import { headers as createHeaders, MsgHdrs } from '@nats-io/transport-node'
import {
  FAILURE_HEADER,
  MessageFailure,
  MessageNotSendable,
  toFailureHeader,
  TransportHeaderReserved,
  TransportHeaders
} from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'

/**
 * Holds the attributes of a message, as JSON
 */
export const ATTRIBUTES_HEADER = 'bus-attributes'

/**
 * Counts how many times handling a message has failed
 */
export const FAILED_ATTEMPTS_HEADER = 'bus-failed-attempts'

/**
 * Counts how many deliveries in a row were abandoned before this copy was made. NATS counts those since.
 */
export const ABANDONED_DELIVERIES_HEADER = 'bus-abandoned-deliveries'

const OWN_HEADERS = [
  ATTRIBUTES_HEADER,
  FAILED_ATTEMPTS_HEADER,
  ABANDONED_DELIVERIES_HEADER,
  FAILURE_HEADER
]

/**
 * What the names of the headers that NATS acts on start with. Some of them delete messages, such as `Nats-Rollup`.
 */
const NATS_HEADER_PREFIX = 'nats-'

/**
 * The most bytes of headers that NATS stores
 */
const MAX_HEADERS = 64 * 1024

/**
 * What a message is sent with leaves out of `MAX_HEADERS` and the server's `max_payload`, so that there's room for what
 * its copies add: the counts, the failure, and what NATS adds to them
 */
export const COPY_ROOM = 8 * 1024

/**
 * What a copy leaves out of it, for the headers of the client and the server: the message id, and the schedule
 */
const NATS_ROOM = 2 * 1024

/**
 * How many characters of an error's name and message are kept when the whole doesn't fit
 */
const MAX_ERROR_LENGTH = 100

const MAX_QUOTED_LENGTH = 100

type HeaderEntries = [name: string, values: readonly string[]][]

/**
 * Quotes a name for an error. Whoever sent the message being handled may have chosen it, so it's shortened, and anything
 * that isn't printable is escaped.
 */
const quote = (name: string): string =>
  JSON.stringify(
    name.length > MAX_QUOTED_LENGTH
      ? `${name.slice(0, MAX_QUOTED_LENGTH)}…`
      : name
  )

const isNatsHeader = (name: string): boolean =>
  name.toLowerCase().startsWith(NATS_HEADER_PREFIX)

const isOwnHeader = (name: string): boolean =>
  OWN_HEADERS.includes(name.toLowerCase())

/**
 * The bytes that headers take, as the client writes them
 */
const sizeOf = (entries: Iterable<[string, readonly string[]]>): number => {
  // NATS/1.0, and the empty line at the end
  let size = 12
  for (const [name, values] of entries) {
    for (const value of values) {
      size += Buffer.byteLength(name) + Buffer.byteLength(value) + 4
    }
  }
  return size
}

/**
 * Adds a header, unless the client refuses its name or value
 * @returns whether it was added
 */
const tryAppend = (headers: MsgHdrs, name: string, value: string): boolean => {
  if (!name) {
    return false
  }
  try {
    headers.append(name, value)
    return true
  } catch {
    return false
  }
}

/**
 * Describes the attribute or header that takes the most room, which is usually the one to fix
 */
const describeLargest = (
  { attributes, stickyAttributes }: MessageAttributes,
  nativeHeaders: TransportHeaders
): string => {
  const [largest] = [
    ...Object.entries(attributes ?? {}).map(
      ([name, value]) => ['attribute', name, value] as const
    ),
    ...Object.entries(stickyAttributes ?? {}).map(
      ([name, value]) => ['sticky attribute', name, value] as const
    ),
    ...Object.entries(nativeHeaders).map(
      ([name, value]) => ['header', name, value] as const
    )
  ]
    .map(([kind, name, value]) => ({
      description: `${kind} ${quote(name)}`,
      size: name.length + String(value).length
    }))
    .sort((a, b) => b.size - a.size)
  return largest ? `. The largest is its ${largest.description}` : ''
}

/**
 * Writes the attributes of a message, and the headers from outgoing middleware, as NATS headers
 * @throws TransportHeaderReserved if a header has a name that the transport or NATS uses itself
 * @throws MessageNotSendable if NATS, or its client, refuses them
 */
export const toNatsHeaders = (
  messageName: string,
  messageAttributes: MessageAttributes | undefined,
  nativeHeaders: TransportHeaders
): MsgHdrs => {
  const attributes: MessageAttributes = {
    ...messageAttributes,
    // The bus always sets a messageId. This only covers the transport being called directly
    messageId: messageAttributes?.messageId ?? randomUUID(),
    attributes: messageAttributes?.attributes ?? {},
    stickyAttributes: messageAttributes?.stickyAttributes ?? {}
  }
  const headers = createHeaders()
  headers.set(ATTRIBUTES_HEADER, JSON.stringify(attributes))
  for (const [name, value] of Object.entries(nativeHeaders)) {
    if (isNatsHeader(name) || isOwnHeader(name)) {
      throw new TransportHeaderReserved(name, 'NatsTransport')
    }
    const text = String(value)
    if (/[\r\n]/.test(text)) {
      throw new MessageNotSendable(
        messageName,
        'NatsTransport',
        `its header ${quote(name)} has a line break, which NATS headers can't have`
      )
    }
    if (!tryAppend(headers, name, text)) {
      throw new MessageNotSendable(
        messageName,
        'NatsTransport',
        `its header ${quote(name)} has a name that NATS doesn't allow. It can have printable ASCII characters, other than spaces and ":"`
      )
    }
  }
  const size = sizeOf(headers)
  const limit = MAX_HEADERS - COPY_ROOM
  if (size > limit) {
    throw new MessageNotSendable(
      messageName,
      'NatsTransport',
      `its headers, with its attributes, take ${size} bytes, and the most is ${limit}${describeLargest(attributes, nativeHeaders)}`
    )
  }
  return headers
}

/**
 * Checks that the server takes the headers and body of a message together
 * @throws MessageNotSendable if it doesn't
 */
export const assertPayloadFits = (
  messageName: string,
  headers: MsgHdrs,
  body: string,
  maxPayload: number
): void => {
  const size = sizeOf(headers) + Buffer.byteLength(body)
  const limit = maxPayload - COPY_ROOM
  if (size > limit) {
    throw new MessageNotSendable(
      messageName,
      'NatsTransport',
      `its body, attributes and headers take ${size} bytes, and the most is ${limit}, which is the max_payload of the NATS server less ${COPY_ROOM}`,
      'Send less, such as the address of a file instead of what is in it, or raise max_payload in the configuration of every NATS server.'
    )
  }
}

/**
 * The counts in the headers of a copy
 */
export interface DeliveryCounts {
  failedAttempts: number
  abandonedDeliveries: number
}

/**
 * The headers of a received message that a copy of it keeps. The transport writes its own again, and those of NATS would
 * act on the copy: a `Nats-Schedule-Next: purge`, which it adds to a message it held back, cancels another schedule.
 */
const headersToCopy = (
  received: ReadonlyMap<string, readonly string[]>
): HeaderEntries =>
  [...received].filter(
    ([name]) =>
      !isNatsHeader(name) && (name === ATTRIBUTES_HEADER || !isOwnHeader(name))
  )

const createCopyHeaders = (entries: HeaderEntries): MsgHdrs => {
  const headers = createHeaders()
  for (const [name, values] of entries) {
    // Another client may have sent one that this one can't, which is left out
    values.forEach(value => tryAppend(headers, name, value))
  }
  return headers
}

const fits = (
  headers: MsgHdrs,
  data: Uint8Array,
  maxPayload: number
): boolean => {
  const size = sizeOf(headers) + NATS_ROOM
  return size <= MAX_HEADERS && size + data.length <= maxPayload
}

/**
 * The headers to put a received message back in its queue with
 * @param counts what the copy says of its deliveries, or `undefined` for one that starts again
 * @returns the headers, or `undefined` if NATS wouldn't take the copy
 */
export const toRetryHeaders = (
  received: ReadonlyMap<string, readonly string[]>,
  data: Uint8Array,
  counts: DeliveryCounts | undefined,
  maxPayload: number
): MsgHdrs | undefined => {
  const headers = createCopyHeaders(headersToCopy(received))
  if (counts) {
    headers.set(FAILED_ATTEMPTS_HEADER, String(counts.failedAttempts))
    headers.set(ABANDONED_DELIVERIES_HEADER, String(counts.abandonedDeliveries))
  }
  return fits(headers, data, maxPayload) ? headers : undefined
}

/**
 * The headers to dead-letter a received message with. If NATS wouldn't take them all, it leaves out the error's stack, then
 * the end of its name and message, then the headers of middleware from the largest, and never the attributes.
 * @returns the headers and how many were left out, or `undefined` if the message can't be copied however few it has
 */
export const toDeadLetterHeaders = (
  received: ReadonlyMap<string, readonly string[]>,
  data: Uint8Array,
  failure: MessageFailure,
  maxPayload: number
): { headers: MsgHdrs; dropped: number } | undefined => {
  let entries = headersToCopy(received)
  const { stack: _stack, ...withoutStack } = failure.error
  const failures = [
    failure,
    { ...failure, error: withoutStack },
    {
      ...failure,
      error: {
        name: failure.error.name.slice(0, MAX_ERROR_LENGTH),
        message: failure.error.message.slice(0, MAX_ERROR_LENGTH)
      }
    }
  ]
  const create = (withFailure: MessageFailure): MsgHdrs => {
    const headers = createCopyHeaders(entries)
    headers.set(FAILURE_HEADER, toFailureHeader(withFailure))
    return headers
  }
  for (const shorter of failures) {
    const headers = create(shorter)
    if (fits(headers, data, maxPayload)) {
      return { headers, dropped: 0 }
    }
  }
  const largestFirst = entries
    .filter(([name]) => name !== ATTRIBUTES_HEADER)
    .sort((a, b) => sizeOf([b]) - sizeOf([a]))
  for (const [index, largest] of largestFirst.entries()) {
    entries = entries.filter(entry => entry !== largest)
    const headers = create(failures.at(-1)!)
    if (fits(headers, data, maxPayload)) {
      return { headers, dropped: index + 1 }
    }
  }
  return undefined
}

/**
 * Reads the first value of a header
 */
export const headerOf = (
  headers: ReadonlyMap<string, readonly string[]>,
  name: string
): string | undefined => headers.get(name)?.[0]

/**
 * Reads the attributes of a message, which are empty if it wasn't sent by a bus
 */
export const readAttributes = (
  headers: ReadonlyMap<string, readonly string[]>
): MessageAttributes => {
  let attributes: Partial<MessageAttributes> | null = null
  try {
    attributes = JSON.parse(
      headerOf(headers, ATTRIBUTES_HEADER) ?? 'null'
    ) as Partial<MessageAttributes> | null
  } catch {
    // Not written by a bus
  }
  return {
    ...(typeof attributes === 'object' ? attributes : undefined),
    attributes: attributes?.attributes ?? {},
    stickyAttributes: attributes?.stickyAttributes ?? {}
  }
}

/**
 * Reads a header that counts something, which is `0` for a message that wasn't returned
 */
export const readCount = (
  headers: ReadonlyMap<string, readonly string[]>,
  name: string
): number => {
  const count = Number(headerOf(headers, name) ?? 0)
  return Number.isSafeInteger(count) && count >= 0 ? count : 0
}

/**
 * Reads all the values of all headers
 * @throws any error if the headers that they come from can't be parsed
 */
export const readHeaders = (
  headers: MsgHdrs | undefined
): Map<string, string[]> =>
  new Map(headers?.keys().map(name => [name, headers.values(name)]))
