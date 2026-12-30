import { Milliseconds } from '../../util'

/**
 * Thrown by a `transaction()` whose work doesn't end in the time set with `withShutdownTimeout()`: `dispose()` stopped waiting
 * for it, or it was called once the bus was told to stop. Nothing it saved or sent is kept. A message whose handlers end after
 * `dispose()` stopped waiting for them is delivered again.
 */
export class ShutdownTimeoutPassed extends Error {
  readonly help =
    'Raise withShutdownTimeout(), and the time your platform gives the process to end, above how long this work takes, or stop accepting requests before you stop the bus. A handler can stop early by watching ctx.signal.'

  /**
   * @param timeoutMs the time set with `withShutdownTimeout()`
   */
  constructor(readonly timeoutMs: Milliseconds) {
    super(
      `This work didn't end within the ${timeoutMs} ms that the bus has to stop, so nothing it saved or sent is kept`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
