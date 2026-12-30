import { Milliseconds } from '../../util'
import { inspect } from '../../util/node-builtins'

/**
 * Thrown when `withShutdownTimeout()` is given anything but a number of milliseconds that a timer can wait for
 */
export class ShutdownTimeoutInvalid extends Error {
  readonly help =
    "Pass a number of milliseconds, 5 seconds less than your platform gives the process to end, such as withShutdownTimeout(25_000) on Kubernetes. Number() returns NaN for an environment variable that isn't set, so give it a default."

  /**
   * @param timeoutMs what was passed to `withShutdownTimeout()`
   * @param maxTimeoutMs the longest it can be
   */
  constructor(
    readonly timeoutMs: unknown,
    readonly maxTimeoutMs: Milliseconds
  ) {
    super(
      `withShutdownTimeout() takes a number of milliseconds above 0, and of ${maxTimeoutMs} at most, but was given ${inspect(timeoutMs)}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
