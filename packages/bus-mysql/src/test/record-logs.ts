import { Logger, LoggerFactory } from '@node-ts/bus-core'

/**
 * Creates loggers that keep what they're given
 */
export const recordLogs = (): {
  loggerFactory: LoggerFactory
  /**
   * The logs whose message or context has a text, each starting with its level
   */
  holding: (text: string) => string[]
} => {
  const logs: string[] = []
  const logAt =
    (level: keyof Logger) =>
    (message: string, context?: object): void => {
      logs.push(`${level} ${message} ${JSON.stringify(context)}`)
    }
  return {
    loggerFactory: () => ({
      debug: logAt('debug'),
      trace: logAt('trace'),
      info: logAt('info'),
      warn: logAt('warn'),
      error: logAt('error'),
      fatal: logAt('fatal')
    }),
    holding: text => logs.filter(log => log.includes(text))
  }
}
