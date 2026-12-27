import { Message } from '@node-ts/bus-messages'
import { HandlerNotRegistered } from '../handler'
import { Logger } from '../logger'
import { BusMiddleware } from '../middleware'
import { serializeError } from '../util'
import { createFirstSeenTracker } from '../util/create-first-seen-tracker'
import { isInstanceOf } from '../util/error-text'
import { UnhandledMessagesOptions } from './unhandled-messages-options'

/**
 * Middleware that marks messages with no handler as handled, so they're deleted. It has to be the innermost, so the
 * user's middleware sees a discarded message as handled.
 * @param discard which messages to discard
 * @param logger warns about the first message of each name that's discarded, up to 1,000 names, and logs the rest at debug
 */
export const discardUnhandledMessages = (
  discard: UnhandledMessagesOptions['discard'],
  logger: Logger
): BusMiddleware => {
  const isFirstDiscard = createFirstSeenTracker()
  let hasLoggedPromise = false
  let hasLoggedRejection = false

  const isDiscarded = (message: Message): boolean => {
    const result: unknown =
      typeof discard === 'function' ? discard(message) : discard
    if (typeof (result as PromiseLike<unknown> | null)?.then === 'function') {
      // Don't leave a rejection of the promise unhandled, which would end the process
      Promise.resolve(result).catch(error => {
        if (!hasLoggedRejection) {
          hasLoggedRejection = true
          logger.error(
            'The promise returned by the withUnhandledMessages() discard function rejected',
            { error: serializeError(error) }
          )
        }
      })
      if (!hasLoggedPromise) {
        hasLoggedPromise = true
        logger.error(
          'withUnhandledMessages() was given a discard function that returns a promise, so it discards nothing',
          { help: 'Return true or false from the function. It is not awaited.' }
        )
      }
    }
    // Only true discards, so a mistake such as returning a promise keeps the message
    return result === true
  }

  return {
    incoming: async ({ message }, next) => {
      try {
        await next()
      } catch (error) {
        if (
          !isInstanceOf(error, HandlerNotRegistered) ||
          !isDiscarded(message)
        ) {
          throw error
        }
        const { messageName } = error
        logger[isFirstDiscard(messageName) ? 'warn' : 'debug'](
          'Message has no handler, so it was deleted, as withUnhandledMessages() is set to',
          { messageName }
        )
      }
    }
  }
}
