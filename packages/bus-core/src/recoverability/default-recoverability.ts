import { DelayedReplyNotSupported, ReturnAddressMissing } from '../error'
import { MessageNameMismatch } from '../handler/error'
import { ReceivedMessageNotSendable } from '../outgoing-message/error'
import { EndpointNotFound, ReturnAddressInvalid } from '../transport/error'
import { Milliseconds } from '../util'
import { WorkflowKeyChanged } from '../workflow/error'
import { causedBy, ErrorType } from './caused-by'
import { UnrecoverableErrorTypeInvalid } from './error'
import { exponentialBackoff, RetryDelay } from './exponential-backoff'
import { deadLetter, retry } from './recoverability-action'
import { RecoverabilityPolicy } from './recoverability-policy'

/**
 * Options for `defaultRecoverability()`
 */
export interface DefaultRecoverabilityOptions {
  /**
   * How many times a message is handled before it's moved to the dead letter queue, counting the first attempt. `1`
   * never retries.
   * @default 10
   */
  maxAttempts?: number | undefined

  /**
   * How long to wait before each retry: a number of milliseconds, or a function of how many times the message has
   * failed so far
   * @default exponentialBackoff()
   */
  delay?: RetryDelay | Milliseconds | undefined

  /**
   * Errors that retrying can't fix, such as validation errors. A message that fails with one of these, found
   * anywhere in the error as `causedBy()` looks, goes to the dead letter queue on its first failure. They're added
   * to `ALWAYS_UNRECOVERABLE`, which are always dead-lettered straight away.
   * @default []
   */
  unrecoverable?: ErrorType[] | undefined
}

const DEFAULT_MAX_ATTEMPTS = 10

/**
 * Errors that `defaultRecoverability()` always dead-letters on the first failure, because handling the message
 * again can never succeed and would only repeat the handler's side effects: a delayed reply, a reply to a message
 * with no return address, a reply to a return address with no queue, a reply to a return address the transport doesn't
 * send to, sending a message whose class has a static `NAME` that isn't
 * its `$name`, sending a message with a schema as it was received, and a workflow handler that changes the workflow's key.
 */
export const ALWAYS_UNRECOVERABLE: readonly ErrorType[] = [
  DelayedReplyNotSupported,
  ReturnAddressMissing,
  EndpointNotFound,
  ReturnAddressInvalid,
  MessageNameMismatch,
  ReceivedMessageNotSendable,
  WorkflowKeyChanged
]

/**
 * Whether `causedBy()` can check an error against this. A circular import, or a build that doesn't check types, can
 * put something else in the list, which would make the policy throw for every failed message.
 */
const isErrorType = (candidate: unknown): candidate is ErrorType => {
  const hasInstance = (
    candidate as { [Symbol.hasInstance]?: unknown } | null | undefined
  )?.[Symbol.hasInstance]
  // An object or class with its own `instanceof` check may expect more of an error than a plain one has
  if (
    typeof hasInstance === 'function' &&
    hasInstance !== Function.prototype[Symbol.hasInstance]
  ) {
    return true
  }
  try {
    // Throws for anything that isn't a class, including functions without a prototype
    void (new Error() instanceof (candidate as ErrorType))
    return true
  } catch {
    return false
  }
}

/**
 * The bus' default recoverability policy. It retries a failed message after `delay` until it has been attempted
 * `maxAttempts` times, then moves it to the dead letter queue. Messages that fail with an `unrecoverable` error, or
 * one of `ALWAYS_UNRECOVERABLE`, are dead-lettered straight away.
 * @param options the attempts, delay and unrecoverable errors
 * @returns a policy for `Bus.configure().withRecoverability()`
 * @throws UnrecoverableErrorTypeInvalid if something in `unrecoverable` isn't a class of error
 * @example
 * Bus.configure().withRecoverability(
 *   defaultRecoverability({ maxAttempts: 5, delay: 1_000, unrecoverable: [ValidationError] })
 * )
 */
export const defaultRecoverability = ({
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  delay = exponentialBackoff(),
  unrecoverable = []
}: DefaultRecoverabilityOptions = {}): RecoverabilityPolicy => {
  const retryDelay: RetryDelay = typeof delay === 'number' ? () => delay : delay
  const givenErrors: unknown[] = [...unrecoverable]
  const unrecoverableErrors = [
    ...ALWAYS_UNRECOVERABLE,
    ...givenErrors.map((candidate, position) => {
      if (!isErrorType(candidate)) {
        throw new UnrecoverableErrorTypeInvalid(
          position,
          candidate === null ? 'null' : typeof candidate
        )
      }
      return candidate
    })
  ]
  return ({ error, failedAttempts }) => {
    if (failedAttempts >= maxAttempts || causedBy(error, unrecoverableErrors)) {
      return deadLetter()
    }
    return retry(retryDelay(failedAttempts))
  }
}
