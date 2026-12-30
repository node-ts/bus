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
 * Whether SNS rejected a request because its topic or subscription doesn't exist
 */
export const isTopicMissing = (error: unknown): boolean =>
  ['NotFoundException', 'NotFound'].includes(
    (error as { name?: string } | undefined)?.name ?? ''
  )
