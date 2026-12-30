import { format } from '../util/node-builtins'
import { Logger } from './logger'
import { showNestedErrors } from './show-nested-errors'

/**
 * Checks a logger's name against the `DEBUG` environment variable, as the `debug` package does: patterns are separated
 * by commas or spaces, `*` matches anything, and those that start with `-` exclude what they match.
 */
const isEnabled = (name: string, patterns: string): boolean => {
  const matches = (pattern: string) =>
    new RegExp(
      `^${pattern.replace(/[^\w*]/g, '\\$&').replace(/\*+/g, '.*')}$`
    ).test(name)
  const all = patterns.split(/[\s,]+/).filter(Boolean)
  return (
    all.some(pattern => !pattern.startsWith('-') && matches(pattern)) &&
    !all.some(pattern => pattern.startsWith('-') && matches(pattern.slice(1)))
  )
}

/**
 * The default logger. To see all log output, run the application with `DEBUG=@node-ts/*` set as an environment
 * variable. It takes the same patterns as the `debug` package, such as `@node-ts/*,-@node-ts/bus-sqs:*`, and writes to
 * stderr.
 *
 * Warnings, errors and fatal errors are always written to stderr so that failures are visible
 * without `DEBUG` set. When `DEBUG` is enabled for the logger's namespace they're written
 * along with the rest of the output instead.
 *
 * Errors in a log's context are printed with their name, message and stack, however deep Node.js would print it.
 */
export class DebugLogger implements Logger {
  private patterns: string | undefined
  private enabled = false

  /**
   * @param name The namespace of the logger, such as `@node-ts/bus-core:service-bus`
   * @param consoleOutput Where warnings and errors are written when `DEBUG` isn't enabled for `name`
   * @default consoleOutput console
   */
  constructor(
    private readonly name: string,
    private readonly consoleOutput: Pick<Console, 'warn' | 'error'> = console
  ) {}

  /**
   * Writes a log if `DEBUG` is enabled for this logger's namespace
   * @returns whether it is
   */
  private log(message: string, meta?: object): boolean {
    // Read each time, since `debug.enable()` and dotenv set it while the application runs
    const patterns = process.env.DEBUG
    if (patterns !== this.patterns) {
      this.patterns = patterns
      this.enabled = isEnabled(this.name, patterns ?? '')
    }
    if (this.enabled) {
      const line = `${new Date().toISOString()} ${this.name} ${message}`
      process.stderr.write(
        `${meta ? format(line, showNestedErrors(meta)) : format(line)}\n`
      )
    }
    return this.enabled
  }

  private logToConsole(
    level: 'warn' | 'error',
    message: string,
    meta?: object
  ): void {
    if (this.log(message, meta)) {
      return
    }
    const line = `${this.name} ${message}`
    if (meta) {
      this.consoleOutput[level](line, showNestedErrors(meta))
    } else {
      this.consoleOutput[level](line)
    }
  }

  debug(message: string, meta?: object): void {
    this.log(message, meta)
  }
  trace(message: string, meta?: object): void {
    this.log(message, meta)
  }
  info(message: string, meta?: object): void {
    this.log(message, meta)
  }
  warn(message: string, meta?: object): void {
    this.logToConsole('warn', message, meta)
  }
  error(message: string, meta?: object): void {
    this.logToConsole('error', message, meta)
  }
  fatal(message: string, meta?: object): void {
    this.logToConsole('error', message, meta)
  }
}
