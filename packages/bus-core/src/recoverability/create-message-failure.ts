import { describeError } from './describe-error'
import { MessageFailure } from './message-failure'

/**
 * Builds the failure metadata of a message being dead-lettered, with its error truncated to fit in a transport
 * header. The bus calls it before `Transport.fail()`; a transport can call it for a message it dead-letters itself,
 * such as one it can't parse. It never throws, whatever the error or message contains, and holds only text and numbers,
 * so `toFailureHeader()` can always write it.
 * @param error what the message failed with
 * @param details how many times it failed, the transport's `endpointName` and the message's `messageId`, which is
 * left out if it isn't a string
 * @returns the failure metadata, with `failedAt` set to now
 */
export const createMessageFailure = (
  error: unknown,
  details: Pick<MessageFailure, 'failedAttempts' | 'endpoint' | 'messageId'>
): MessageFailure => ({
  error: describeError(error),
  failedAttempts: details.failedAttempts,
  endpoint: details.endpoint,
  // It comes from the message, so a sender outside the bus can set it to anything
  messageId:
    typeof details.messageId === 'string' ? details.messageId : undefined,
  failedAt: new Date().toISOString()
})
