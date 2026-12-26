import { HandlerNotRegistered } from '../handler'
import { Logger } from '../logger'
import { BusMiddleware } from '../middleware'
import { UnhandledMessagesOptions } from './unhandled-messages-options'

/**
 * Middleware that marks messages with no handler as handled, so they're deleted. It has to be the innermost, so the
 * user's middleware sees a discarded message as handled.
 * @param discard which messages to discard
 * @param logger logs each message that's discarded
 */
export const discardUnhandledMessages = (
  discard: UnhandledMessagesOptions['discard'],
  logger: Logger
): BusMiddleware => ({
  incoming: async ({ message }, next) => {
    try {
      await next()
    } catch (error) {
      if (!(error instanceof HandlerNotRegistered)) {
        throw error
      }
      // Only true discards, so a mistake such as returning a promise keeps the message
      const isDiscarded =
        (typeof discard === 'function' ? discard(message) : discard) === true
      if (!isDiscarded) {
        throw error
      }
      logger.debug('Message has no handler, so it was discarded', {
        messageName: error.messageName
      })
    }
  }
})
