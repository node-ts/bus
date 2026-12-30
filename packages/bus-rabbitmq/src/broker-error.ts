import { IllegalOperationError } from 'amqplib'

/**
 * The AMQP reply code of a channel the broker closed because an exchange or queue doesn't exist
 */
const NOT_FOUND = 404

/**
 * The AMQP reply code of a channel the broker closed because the user has no permission for what it did
 */
const ACCESS_REFUSED = 403

/**
 * The AMQP reply code of a channel the broker closed because what it declared exists with other settings
 */
const PRECONDITION_FAILED = 406

/**
 * The AMQP reply codes of a refused declare or bind that passes only once somebody fixes the cause: no permission, a
 * queue that's exclusive to another connection, and one that exists with other arguments. Any other can pass on its own,
 * such as a 404 while the node that has the queue is down.
 */
const LASTING_REFUSALS = [ACCESS_REFUSED, 405, PRECONDITION_FAILED]

/**
 * Whether the broker closed a channel because the exchange or queue it was checked for doesn't exist
 */
export const isNotFound = (error: unknown): boolean =>
  (error as { code?: unknown } | undefined)?.code === NOT_FOUND

/**
 * Whether the broker says that a queue exists but can't be used, as when the node that has it is down. That's a 404 too, but
 * the queue keeps its messages.
 */
export const isQueueUnavailable = (error: unknown, queue: string): boolean =>
  isNotFound(error) &&
  (error as Error).message.includes(` queue '${queue}'`) &&
  !(error as Error).message.includes(` no queue '${queue}'`)

/**
 * Whether the broker closed a channel because the user has no permission on the exchange or queue it was checked for
 */
export const isAccessRefused = (error: unknown): boolean =>
  (error as { code?: unknown } | undefined)?.code === ACCESS_REFUSED

/**
 * Whether the broker closed a channel because it refused what was done on it. Only its errors have a numeric code.
 */
export const isRefused = (error: unknown): error is Error & { code: number } =>
  typeof (error as { code?: unknown } | undefined)?.code === 'number'

/**
 * Whether the broker refused to declare a queue or exchange because it exists with other settings
 */
export const isDeclaredOtherwise = (error: unknown): boolean =>
  (error as { code?: unknown } | undefined)?.code === PRECONDITION_FAILED

/**
 * Whether a refused declare or bind can pass without anybody fixing it
 */
export const isTemporaryRefusal = ({ code }: { code: number }): boolean =>
  !LASTING_REFUSALS.includes(code)

/**
 * Whether a request failed because its channel or connection was lost, rather than because the broker refused it
 */
export const isChannelLost = (error: unknown): boolean =>
  error instanceof IllegalOperationError ||
  (error instanceof Error && error.message.startsWith('Channel ended'))

/**
 * Swallows the error amqplib throws when closing a channel or connection that's already closing or
 * has been lost
 */
export const ignoreIllegalOperation = (error: unknown): void => {
  if (!(error instanceof IllegalOperationError)) {
    throw error
  }
}

/**
 * Gets the code of an error as text: the broker's reply code, or that of Node.js, such as `ECONNRESET`
 */
export const codeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | undefined)?.code
  return code === undefined ? undefined : String(code)
}
