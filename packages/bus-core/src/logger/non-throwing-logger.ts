import { serializeError } from '../util'
import { summarizeError } from '../util/error-text'
import { Logger } from './logger'
import { LoggerFactory } from './logger-factory'

type LogLevel = keyof Logger

/**
 * Makes a copy of a log's context that any logger can write. Each value is limited on its own, so a large message
 * can't push out the error it's logged with.
 */
const toWritable = (meta: object): object =>
  Object.fromEntries(
    Object.entries(meta).map(([key, value]) => [key, serializeError(value)])
  )

/**
 * Wraps a logger factory so that its loggers never throw. The bus logs received messages and errors, and a logger
 * that writes JSON throws on some of what they can contain, such as values nested thousands of levels deep. If that
 * reached the bus, the message being logged would never be retried or dead-lettered.
 * @param loggerFactory creates the loggers to write to
 * @returns a factory of loggers that write the same logs. When a logger throws, the message is logged again with a
 * copy of its context that JSON can write, and the logger's error in `loggingError`. The first time that throws too,
 * a warning is written to the console.
 */
export const createNonThrowingLoggerFactory = (
  loggerFactory: LoggerFactory
): LoggerFactory => {
  let hasWarned = false

  const warnOnce = (target: string, error: unknown): void => {
    if (hasWarned) {
      return
    }
    hasWarned = true
    console.warn(
      `${target} The logger passed to withLogger() threw, so logs are being lost. Fix the logger so it doesn't throw. This is only logged once.`,
      summarizeError(error)
    )
  }

  return target => {
    const logger = loggerFactory(target)
    const logAt =
      (level: LogLevel) =>
      (...log: [message: string, meta?: object]): void => {
        try {
          logger[level](...log)
        } catch (error) {
          try {
            const [message, meta = {}] = log
            logger[level](message, {
              ...toWritable(meta),
              loggingError: serializeError(error)
            })
          } catch (retryError) {
            warnOnce(target, retryError)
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
}
