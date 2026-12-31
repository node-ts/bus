/**
 * The status codes of gRPC that Pub/Sub's errors have as their `code`
 */
export enum StatusCode {
  Cancelled = 1,
  Unknown = 2,
  InvalidArgument = 3,
  DeadlineExceeded = 4,
  NotFound = 5,
  AlreadyExists = 6,
  PermissionDenied = 7,
  ResourceExhausted = 8,
  Aborted = 10,
  Internal = 13,
  Unavailable = 14,
  Unauthenticated = 16
}

/**
 * What Pub/Sub says of a message's ack id, on a subscription with exactly-once delivery, once it no longer holds the message
 * for the receiver
 */
const ACK_ID_INVALID = 'PERMANENT_FAILURE_INVALID_ACK_ID'

const codeOf = (error: unknown): unknown =>
  (error as { code?: unknown } | undefined)?.code

export const hasCode = (error: unknown, ...codes: StatusCode[]): boolean =>
  codes.includes(codeOf(error) as StatusCode)

/**
 * The status code of an error of a request to Pub/Sub
 */
export const codeOfStatus = (error: unknown): StatusCode | undefined => {
  const code = codeOf(error)
  return typeof code === 'number' && code in StatusCode
    ? (code as StatusCode)
    : undefined
}

/**
 * The name of an error's status code, such as `NOT_FOUND`, for `bus.health()`
 */
export const nameOfCode = (error: unknown): string | undefined => {
  const name = StatusCode[codeOf(error) as StatusCode] as string | undefined
  return name?.replace(/(?<=[a-z])(?=[A-Z])/g, '_').toUpperCase()
}

/**
 * Whether a request got no answer that says anything about what it asked for. The connection may be lost, or Pub/Sub have a
 * problem of its own.
 */
export const isConnectionProblem = (error: unknown): boolean =>
  typeof codeOf(error) !== 'number' ||
  hasCode(
    error,
    StatusCode.Cancelled,
    StatusCode.Unknown,
    StatusCode.DeadlineExceeded,
    StatusCode.Internal,
    StatusCode.Unavailable
  )

/**
 * Whether Pub/Sub is certain that the receiver no longer holds the message. It only says so for a subscription with
 * exactly-once delivery, and answers any other as if it did.
 */
export const isNoLongerHeld = (error: unknown): boolean =>
  Object.values(
    (error as { errorInfoMetadata?: Record<string, unknown> } | undefined)
      ?.errorInfoMetadata ?? {}
  ).includes(ACK_ID_INVALID)

/**
 * Adds an explanation to the text of an error of Google's client. The error stays the same one, with its class and code. One
 * that can't be changed, such as a frozen one, is returned as it is.
 */
export const explainError = (error: unknown, explanation: string): unknown => {
  try {
    if (error instanceof Error && !error.message.includes(explanation)) {
      const frames = /\n\s+at [^]*$/.exec(error.stack ?? '')?.[0] ?? ''
      error.message = `${error.message.replace(/\.?\s*$/, '')}. ${explanation}`
      // The stack has a copy of the text, which is what's logged
      error.stack = `${error.name}: ${error.message}${frames}`
    }
  } catch {
    // Explaining it must not replace it with another error
  }
  return error
}

/**
 * Adds the role that's missing to an error, if Pub/Sub refused a request for want of a permission
 * @param role the role that has the permission
 * @param resource the topic, subscription or project it's needed on
 */
export const explainIfDenied = (
  error: unknown,
  role: string,
  resource: string
): unknown =>
  hasCode(error, StatusCode.PermissionDenied)
    ? explainError(
        error,
        `Give the service's account ${role} on ${resource}, which is one of the roles that \`bus provision --permissions\` prints`
      )
    : error
