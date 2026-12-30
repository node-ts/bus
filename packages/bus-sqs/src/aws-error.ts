import { QueueDoesNotExist } from '@aws-sdk/client-sqs'

/**
 * Whether SQS rejected a request because its queue doesn't exist, whichever protocol reported it
 */
export const isQueueMissing = (error: unknown): boolean =>
  error instanceof QueueDoesNotExist ||
  ['QueueDoesNotExist', 'AWS.SimpleQueueService.NonExistentQueue'].includes(
    (error as { name?: string } | undefined)?.name ?? ''
  )

/**
 * Whether SQS rejected a message for what's in it, such as its size, the number of its attributes or a character that
 * isn't allowed, whichever protocol reported it
 */
export const isMessageInvalid = (error: unknown): boolean =>
  /^Invalid(ParameterValue|MessageContents)/.test(
    (error as { name?: string } | undefined)?.name ?? ''
  )

/**
 * Whether AWS answered that it didn't carry out a request because of what's in it. A request that was throttled, failed on
 * AWS' side or got no answer isn't refused. `$fault` can't tell, since the SDK also sets it to `client` for errors of the
 * server that it doesn't know.
 */
export const isRefused = (error: unknown): boolean => {
  const { name = '', $metadata } = (error ?? {}) as {
    name?: string
    $metadata?: { httpStatusCode?: number }
  }
  const status = $metadata?.httpStatusCode ?? 0
  return (
    status >= 400 &&
    status < 500 &&
    status !== 429 &&
    !/throttl|LimitExceeded|TooManyRequests|OverLimit/i.test(name)
  )
}

/**
 * Whether SNS or SQS refused a request because the caller isn't allowed to make it
 */
export const isAccessDenied = (error: unknown): boolean =>
  [
    'AuthorizationErrorException',
    'AuthorizationError',
    'AccessDenied',
    'AccessDeniedException'
  ].includes((error as { name?: string } | undefined)?.name ?? '')

/**
 * Whether SNS itself refused a request because the caller isn't allowed to make it. Other services have names of their
 * own for that, such as STS' `AccessDenied` when the service's role can't be assumed, and SNS wasn't asked then.
 */
export const isRefusedBySnsPolicy = (error: unknown): error is Error =>
  ['AuthorizationErrorException', 'AuthorizationError'].includes(
    (error as { name?: string } | undefined)?.name ?? ''
  )

/**
 * Whether SNS rejected a request because its topic or subscription doesn't exist
 */
export const isTopicMissing = (error: unknown): error is Error =>
  ['NotFoundException', 'NotFound'].includes(
    (error as { name?: string } | undefined)?.name ?? ''
  )

/**
 * Adds an explanation to the text of an AWS error. The error stays the same one, with its class, name and fields, so code
 * that checks for it still works. One that can't be changed, such as a frozen one, is returned as it is.
 */
export const explainError = <T extends Error>(
  error: T,
  explanation: string
): T => {
  try {
    // A client could reject with the same error twice
    if (!error.message.includes(explanation)) {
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
