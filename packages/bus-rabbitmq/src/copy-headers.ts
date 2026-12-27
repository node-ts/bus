import {
  FAILURE_HEADER,
  fromFailureHeader,
  MessageFailure,
  toFailureHeader
} from '@node-ts/bus-core'
import { MAX_HEADERS, sizeOfHeaders } from './headers-size'

/**
 * Counts how many times handling the message has failed
 */
export const FAILED_ATTEMPTS_HEADER = 'failedAttempts'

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
 * Whether the broker writes a header when it dead-letters a message, as it does when a retry queue's delay ends
 */
export const isBrokerHeader = (name: string): boolean =>
  name === DEATHS_HEADER ||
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
 * Makes the headers of a retried message fit, by leaving out those the broker wrote if they don't
 * @param headers the headers the copy should have
 * @returns the headers to copy it with, or undefined if they can't fit
 */
export const fitRetryHeaders = (headers: Headers): Headers | undefined =>
  [headers, withoutBrokerHeaders(headers)].find(headersFit)

/**
 * Makes the headers of a dead letter fit, by leaving out the least useful first: what the broker wrote, the error's
 * stack, the end of its name and message, then the sender's own headers from the largest. It never leaves out the
 * failure, or what a replay needs.
 * @param received the headers of the message, without those the dead letter shouldn't have
 * @param failure why the message failed
 * @returns the headers to copy it with, and the names of those left out, or undefined if they can't fit
 */
export const fitDeadLetterHeaders = (
  received: Headers,
  failure: MessageFailure
): { headers: Headers; dropped: string[] } | undefined => {
  let headers = { ...received }
  let fittedFailure = failure
  const dropped: string[] = []
  const listed = Array.isArray(received[DROPPED_HEADERS_HEADER])
    ? [...(received[DROPPED_HEADERS_HEADER] as unknown[])]
    : []

  const list = (name: string) => {
    if (listed.includes(name) || listed.at(-1) === MORE_NAMES) {
      return
    }
    const size = Buffer.byteLength([...listed, name].join())
    listed.push(size <= MAX_DROPPED_NAMES_BYTES ? name : MORE_NAMES)
  }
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
