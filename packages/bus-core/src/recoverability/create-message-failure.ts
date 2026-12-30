import { HandlerDispatchRejected } from '../handler/error'
import { errorTextOf, isInstanceOf, readOr } from '../util/error-text'
import { MessageFailure, MessageFailureError } from './message-failure'

const MAX_ERROR_NAME_LENGTH = 200
const MAX_ERROR_MESSAGE_LENGTH = 1_000
const MAX_ERROR_STACK_LENGTH = 4_000

const truncate = (value: string, maxLength: number): string =>
  value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value

/**
 * The error of the one handler that failed, whose stack points at the handler rather than the bus, or else the error
 * itself
 */
const handlerErrorOf = (error: unknown): unknown =>
  isInstanceOf(error, HandlerDispatchRejected) && error.rejections.length === 1
    ? handlerErrorOf(error.rejections[0])
    : error

/**
 * Describes an error for failure metadata. A `HandlerDispatchRejected` with one handler's error is described by that
 * error.
 */
const describeError = (error: unknown): MessageFailureError => {
  const { name, message, stack } = errorTextOf(
    // A rejection's getter can throw, and one that contains itself runs out of stack
    readOr(() => handlerErrorOf(error), error)
  )
  return {
    name: truncate(name, MAX_ERROR_NAME_LENGTH),
    message: truncate(message, MAX_ERROR_MESSAGE_LENGTH),
    ...(stack ? { stack: truncate(stack, MAX_ERROR_STACK_LENGTH) } : {})
  }
}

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
