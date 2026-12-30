import { Milliseconds } from '../../util'

/**
 * Thrown by a `transaction()` that was being committed when the time set with `withShutdownTimeout()` was up. Unlike with
 * `ShutdownTimeoutPassed`, what it saved and sent may have been kept.
 */
export class TransactionOutcomeUnknown extends Error {
  readonly help =
    'Look up what the work saved before you run it again. To see how it ended, stop accepting requests before you stop the bus, or raise withShutdownTimeout().'

  /**
   * @param timeoutMs the time set with `withShutdownTimeout()`
   * @param cause the persistence's error, if it answered
   */
  constructor(
    readonly timeoutMs: Milliseconds,
    cause?: unknown
  ) {
    super(
      `The ${timeoutMs} ms that the bus has to stop were up while a transaction() was being committed, so it may or may not have been kept`,
      { cause }
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
