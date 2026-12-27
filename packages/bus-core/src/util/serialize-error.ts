import { serializeError as serializeWithDepth } from 'serialize-error'
import { errorTextOf } from './error-text'

/**
 * Deep enough to keep an ordinary error whole, and shallow enough for this and `JSON.stringify` not to run out of
 * stack. serialize-error also counts the objects next to each other against it, such as the errors of an
 * `AggregateError`, so a low limit would leave some of those out.
 */
const MAX_DEPTH = 100

/**
 * Turns anything that was thrown into a plain object to log. It never throws, so logging a failure can't stop the
 * message that failed from being retried or dead-lettered: values nested too deeply are cut off, and an error that
 * can't be read, such as one with a getter or `toJSON` that throws, is logged with just its name, message and stack.
 * @param error what was thrown
 * @returns a plain object with the error's properties, or the value itself if it isn't an object
 * @example
 * logger.warn('Could not settle message', { error: serializeError(error) })
 */
export const serializeError = (error: unknown): unknown => {
  try {
    return serializeWithDepth(error, { maxDepth: MAX_DEPTH }) as unknown
  } catch {
    return errorTextOf(error)
  }
}
