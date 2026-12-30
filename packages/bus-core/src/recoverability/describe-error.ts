import { HandlerDispatchRejected } from '../handler/error'
import { errorTextOf, isInstanceOf, readOr } from '../util/error-text'
import { MessageFailureError } from './message-failure'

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
export const describeError = (error: unknown): MessageFailureError => {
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
