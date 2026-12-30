import { isServiceBusError, ServiceBusError } from '@azure/service-bus'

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
 * Whether Service Bus refused a request because the credentials don't have the right for it, or aren't valid
 */
export const isAccessDenied = (error: unknown): error is ServiceBusError =>
  isServiceBusError(error) && error.code === 'UnauthorizedAccess'

/**
 * Adds an explanation to the text of an error of the client. The error stays the same one, with its class, name and
 * fields, so code that checks for it still works. One that can't be changed, such as a frozen one, is returned as it is.
 */
export const explainError = <T extends Error>(
  error: T,
  explanation: string
): T => {
  try {
    // The client could reject with the same error twice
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

/**
 * Whether Service Bus rejected a message as larger than it allows
 */
export const isMessageTooLarge = (error: unknown): boolean =>
  (lastError(error) as { code?: string } | undefined)?.code ===
  'MessageSizeExceeded'
