import {
  FAILURE_HEADER,
  fromFailureHeader,
  MessageFailure,
  toFailureHeader
} from '@node-ts/bus-core'
import { isShortString, MAX_HEADERS, sizeOfHeaders } from './headers-size'

/**
 * Counts how many times handling the message has failed
 */
export const FAILED_ATTEMPTS_HEADER = 'failedAttempts'

/**
 * Counts how many deliveries in a row were abandoned before this copy was made. A quorum queue counts those since.
 */
export const ABANDONED_DELIVERIES_HEADER = 'abandonedDeliveries'

/**
 * The headers in which a quorum queue counts the deliveries of a message that weren't settled: `x-acquired-count` on
 * RabbitMQ 4.3, which includes those after a consumer timeout, and `x-delivery-count` before
 */
export const DELIVERY_COUNT_HEADERS = ['x-acquired-count', 'x-delivery-count']

/**
 * Which of `DELIVERY_COUNT_HEADERS` a broker writes. It leaves the other as the sender set it.
 * @param version the broker's version, such as `4.3.9`
 */
export const deliveryCountHeaderOf = (version: string): string => {
  const [major, minor] = version.split('.').map(Number)
  return major > 4 || (major === 4 && minor >= 3)
    ? 'x-acquired-count'
    : 'x-delivery-count'
}

/**
 * Names the headers that were left out of a dead letter because they didn't fit
 */
export const DROPPED_HEADERS_HEADER = 'droppedHeaders'

/**
 * Marks a dead letter that waits because the dead letter queue refused it. Its value is the `failedAt` of the message's
 * `bus-failure`. A version without this header handles the message instead, and leaves the marker on its own dead letter
 * with a new failure. The two then differ, so when that's replayed it's handled, not taken for one that waits.
 */
export const DEAD_LETTER_PENDING_HEADER = 'deadLetterPending'

/**
 * The header with the broker's record of each time a message was dead-lettered
 */
const DEATHS_HEADER = 'x-death'

/**
 * The most bytes of names `droppedHeaders` lists before it ends with `...`
 */
const MAX_DROPPED_NAMES_BYTES = 1_000
const MORE_NAMES = '...'

/**
 * How many characters of an error's name and message are kept when the whole doesn't fit
 */
const MAX_ERROR_LENGTH = 100

/**
 * What a replayed message needs, such as to find its workflow, and the names of what was left out before
 */
const KEPT_HEADERS = new Set([
  'attributes',
  'stickyAttributes',
  'sentAt',
  DROPPED_HEADERS_HEADER
])

type Headers = Record<string, unknown>

/**
 * Whether the broker writes a header: when it dead-letters a message, as it does when a retry queue's delay ends, or when
 * a quorum queue delivers one again
 */
export const isBrokerHeader = (name: string): boolean =>
  name === DEATHS_HEADER ||
  DELIVERY_COUNT_HEADERS.includes(name) ||
  name.startsWith('x-first-death-') ||
  name.startsWith('x-last-death-')

/**
 * Leaves out the headers the broker wrote. The attempts they count are already in `TransportMessage.failedAttempts`.
 */
export const withoutBrokerHeaders = (headers: Headers): Headers =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => !isBrokerHeader(name))
  )

/**
 * Finds the properties of a received message that are too long to be sent again. amqplib decodes each byte that isn't
 * valid UTF-8 as a character that takes three, so one that another client sent can be.
 */
export const findLongProperties = (properties: object): string[] =>
  Object.entries(properties)
    .filter(([, value]) => typeof value === 'string' && !isShortString(value))
    .map(([name]) => name)

/**
 * The headers in which a sender lists more routing keys. The broker reads them on a copy too, and would send that to
 * other queues than the one it's for.
 */
const ROUTING_HEADERS = ['CC', 'BCC']

/**
 * How deep a header's tables and arrays can be nested. amqplib encodes them recursively, so thousands of levels run it
 * out of stack.
 */
const MAX_DEPTH = 100

/**
 * Whether amqplib can encode a header value it decoded, which isn't so for all that other clients can send
 */
const canEncode = (value: unknown, depth = 0): boolean => {
  if (typeof value === 'number') {
    // NaN, and anything below the smallest long, is written as a long, which throws
    return value >= -(2 ** 63)
  }
  if (typeof value !== 'object' || value === null || Buffer.isBuffer(value)) {
    return true
  }
  if (depth >= MAX_DEPTH) {
    return false
  }
  // amqplib reads a `!` key as the type to encode a value as. It only decodes these two that way.
  if (Object.hasOwn(value, '!')) {
    const { '!': type, value: typed } = value as Record<string, any>
    return type === 'timestamp'
      ? Number.isInteger(typed) && typed >= 0 && typed < 2 ** 64
      : type === 'decimal' &&
          Number.isInteger(typed?.digits) &&
          typed.digits >= 0 &&
          typed.digits < 2 ** 32 &&
          typed.places >= 0 &&
          typed.places < 256
  }
  return Object.entries(value).every(
    ([name, item]) => isShortString(name) && canEncode(item, depth + 1)
  )
}

/**
 * The names `droppedHeaders` already lists. A sender can set it to anything.
 */
const droppedBefore = (headers: Headers): string[] => {
  const listed = headers[DROPPED_HEADERS_HEADER]
  return Array.isArray(listed)
    ? listed.filter((name): name is string => typeof name === 'string')
    : []
}

/**
 * Adds a name to the list in `droppedHeaders`, unless it's full
 */
const listDropped = (listed: string[], name: string): void => {
  if (listed.includes(name) || listed.at(-1) === MORE_NAMES) {
    return
  }
  const size = Buffer.byteLength([...listed, name].join())
  listed.push(size <= MAX_DROPPED_NAMES_BYTES ? name : MORE_NAMES)
}

/**
 * Leaves out the headers that a copy can't have: those that route it elsewhere, and those that can't be sent again, which
 * it names in `droppedHeaders`
 */
const toCopyHeaders = (
  received: Headers
): { headers: Headers; dropped: string[] } => {
  const headers = Object.fromEntries(
    Object.entries(received).filter(([name]) => !ROUTING_HEADERS.includes(name))
  )
  const dropped = Object.keys(headers).filter(
    name => !isShortString(name) || !canEncode(headers[name])
  )
  if (!dropped.length) {
    return { headers, dropped }
  }
  const listed = droppedBefore(headers)
  dropped.forEach(name => listDropped(listed, name))
  return {
    headers: {
      ...Object.fromEntries(
        Object.entries(headers).filter(([name]) => !dropped.includes(name))
      ),
      [DROPPED_HEADERS_HEADER]: listed
    },
    dropped
  }
}

/**
 * Whether headers can be sent without closing the connection
 */
export const headersFit = (headers: Headers): boolean =>
  sizeOfHeaders(headers) <= MAX_HEADERS

/**
 * Reads the failure of a dead letter that waits for its queue
 * @returns undefined if the message isn't one, so it should be handled
 */
export const pendingFailureOf = (
  headers: Headers
): MessageFailure | undefined => {
  const pending = headers[DEAD_LETTER_PENDING_HEADER]
  const failure = fromFailureHeader(headers[FAILURE_HEADER])
  return typeof pending === 'string' && failure?.failedAt === pending
    ? failure
    : undefined
}

/**
 * Leaves out the headers of a retried message that the broker wrote, and those that a copy can't have. RabbitMQ 3.13
 * silently drops a retry whose `x-death` says that the service queue dead-lettered it before, as a cycle.
 * @param headers the headers the copy should have
 * @returns the headers to copy it with, or undefined if they can't fit
 */
export const fitRetryHeaders = (received: Headers): Headers | undefined => {
  const { headers } = toCopyHeaders(withoutBrokerHeaders(received))
  return headersFit(headers) ? headers : undefined
}

/**
 * Makes the headers of a dead letter fit, by leaving out those that a copy can't have, then the least useful first: what the
 * broker wrote, the error's stack, the end of its name and message, then the sender's own headers from the largest. It never leaves out the
 * failure, or what a replay needs.
 * @param received the headers of the message, without those the dead letter shouldn't have
 * @param failure why the message failed
 * @returns the headers to copy it with, and the names of those left out, or undefined if they can't fit
 */
export const fitDeadLetterHeaders = (
  received: Headers,
  failure: MessageFailure
): { headers: Headers; dropped: string[] } | undefined => {
  const encodable = toCopyHeaders(received)
  let headers = { ...encodable.headers }
  let fittedFailure = failure
  const dropped = [...encodable.dropped]
  const listed = droppedBefore(headers)
  const list = (name: string) => listDropped(listed, name)
  const fitted = (): Headers => ({
    ...headers,
    ...(listed.length ? { [DROPPED_HEADERS_HEADER]: listed } : {}),
    [FAILURE_HEADER]: toFailureHeader(fittedFailure)
  })
  // Always leaves room for the time of the failure, for marking a dead letter that has to wait for its queue
  const fits = () =>
    headersFit({
      ...fitted(),
      [DEAD_LETTER_PENDING_HEADER]: failure.failedAt
    })

  const brokerHeaders = Object.keys(headers).filter(isBrokerHeader)
  if (!fits() && brokerHeaders.length) {
    headers = withoutBrokerHeaders(headers)
    dropped.push(...brokerHeaders)
    list(DEATHS_HEADER)
  }
  if (!fits()) {
    const { stack: _stack, ...error } = failure.error
    fittedFailure = { ...failure, error }
  }
  if (!fits()) {
    const { name, message } = failure.error
    fittedFailure = {
      ...failure,
      error: {
        name: name.slice(0, MAX_ERROR_LENGTH),
        message: message.slice(0, MAX_ERROR_LENGTH)
      }
    }
  }
  const senderHeaders = Object.keys(headers)
    .filter(name => !KEPT_HEADERS.has(name) && name !== FAILURE_HEADER)
    .sort(
      (a, b) =>
        sizeOfHeaders({ [b]: headers[b] }) - sizeOfHeaders({ [a]: headers[a] })
    )
  for (const name of senderHeaders) {
    if (fits()) {
      break
    }
    delete headers[name]
    dropped.push(name)
    list(name)
  }

  return fits() ? { headers: fitted(), dropped } : undefined
}
