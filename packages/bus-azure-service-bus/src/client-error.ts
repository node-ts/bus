import { isServiceBusError } from '@azure/service-bus'

/**
 * The error of the last attempt, when the client tried several times and gives an `AggregateError`, whose own message
 * is empty and whose `errors` aren't logged
 */
export const lastError = (error: unknown): unknown => {
  const errors = (error as Partial<AggregateError> | undefined)?.errors
  return Array.isArray(errors) && errors.length ? errors.at(-1) : error
}

/**
 * Whether Service Bus rejected a call because its queue, topic or subscription doesn't exist
 */
export const isEntityMissing = (error: unknown): boolean =>
  isServiceBusError(error) && error.code === 'MessagingEntityNotFound'

/**
 * Whether Service Bus refused a request because the credentials don't have the right for it
 */
export const isAccessDenied = (error: unknown): boolean =>
  isServiceBusError(error) && error.code === 'UnauthorizedAccess'

/**
 * Whether Service Bus rejected a message as larger than it allows
 */
export const isMessageTooLarge = (error: unknown): boolean =>
  (lastError(error) as { code?: string } | undefined)?.code ===
  'MessageSizeExceeded'
