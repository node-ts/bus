import { Milliseconds } from '../../util'

/**
 * Thrown by a `transaction()` whose work ends after `dispose()` stopped waiting for it. Nothing it saved or sent is kept. A
 * message whose handlers end that late is delivered again.
 */
export class ShutdownTimeoutPassed extends Error {
  readonly help =
    'Raise withShutdownTimeout(), and the time your platform gives the process to end, above how long this work takes, or stop accepting requests before you dispose the bus. A handler can stop early by watching ctx.signal.'

  /**
   * @param timeoutMs the time set with `withShutdownTimeout()`
   */
  constructor(readonly timeoutMs: Milliseconds) {
    super(
      `The bus was disposed before this work ended, ${timeoutMs} ms after it began to stop, so nothing it saved or sent is kept`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
