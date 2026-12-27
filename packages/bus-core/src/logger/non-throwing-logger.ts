import { serializeError } from '../util'
import { Logger } from './logger'

type LogLevel = keyof Logger

/**
 * Wraps a logger so that it never throws. The bus logs received messages and errors, and a logger that writes JSON
 * throws on some of what they can contain, such as values nested thousands of levels deep. If that reached the bus,
 * the message being logged would never be retried or dead-lettered.
 * @param logger the logger to write to
 * @returns a logger that writes the same logs. When `logger` throws, the message is logged again with the error in
 * `loggingError` instead of its context.
 */
export const createNonThrowingLogger = (logger: Logger): Logger => {
  const logAt =
    (level: LogLevel) =>
    (...log: [message: string, meta?: object]): void => {
      try {
        logger[level](...log)
      } catch (error) {
        try {
          logger[level](log[0], { loggingError: serializeError(error) })
        } catch {
          // The logger itself is failing, so there's nowhere to report it
        }
      }
    }
  return {
    debug: logAt('debug'),
    trace: logAt('trace'),
    info: logAt('info'),
    warn: logAt('warn'),
    error: logAt('error'),
    fatal: logAt('fatal')
  }
}
