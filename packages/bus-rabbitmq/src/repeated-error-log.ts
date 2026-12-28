import { Logger, Milliseconds } from '@node-ts/bus-core'

/**
 * How often an error is logged while it repeats
 */
const REPEATED_ERROR_INTERVAL_MS: Milliseconds = 60_000

/**
 * Logs an error that repeats with each attempt at something: the first time, then once a minute at most. The others are
 * logged for debugging.
 */
export class RepeatedErrorLog {
  private loggedAt: number | undefined

  constructor(private readonly logger: Logger) {}

  log(message: string, context: object): void {
    const now = Date.now()
    if (
      this.loggedAt !== undefined &&
      now - this.loggedAt < REPEATED_ERROR_INTERVAL_MS
    ) {
      this.logger.debug(message, context)
      return
    }
    this.loggedAt = now
    this.logger.error(message, context)
  }

  /**
   * Has the next error logged straight away, once what failed has worked
   * @returns whether an error was logged since it was last reset
   */
  reset(): boolean {
    const wasLogged = this.loggedAt !== undefined
    this.loggedAt = undefined
    return wasLogged
  }
}
