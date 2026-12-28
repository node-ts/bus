import { DebugLogger, Logger, LoggerFactory } from '@node-ts/bus-core'
import { inspect } from 'node:util'

/**
 * Keeps what a bus logs at every level, with everything the logged objects hold, however deep or hidden, and logs it as
 * a bus does by default
 */
export class RecordingLogger {
  readonly logs: string[] = []

  /**
   * To pass to `withLogger()`
   */
  readonly factory: LoggerFactory = target => {
    const defaultLogger = new DebugLogger(target)
    const logAt =
      (level: keyof Logger) =>
      (message: string, meta?: object): void => {
        defaultLogger[level](message, meta)
        const written = inspect(meta, {
          depth: null,
          showHidden: true,
          maxArrayLength: null,
          maxStringLength: null
        })
        this.logs.push(`${level} ${target} ${message} ${written}`)
      }
    return {
      debug: logAt('debug'),
      trace: logAt('trace'),
      info: logAt('info'),
      warn: logAt('warn'),
      error: logAt('error'),
      fatal: logAt('fatal')
    } satisfies Logger
  }

  /**
   * The logs that hold a text
   */
  holding(text: string): string[] {
    return this.logs.filter(log => log.includes(text))
  }
}
