import { inspect } from '../../util/node-builtins'

/**
 * Thrown when `withMaxLeaseRenewal()` is given anything but a number of milliseconds of 0 or more
 */
export class MaxLeaseRenewalInvalid extends Error {
  readonly help =
    "Pass how long the slowest handler takes, in milliseconds, such as withMaxLeaseRenewal(15 * 60_000), or 0 to renew nothing. Number() returns NaN for an environment variable that isn't set, so give it a default."

  /**
   * @param maxRenewalMs what was passed to `withMaxLeaseRenewal()`
   */
  constructor(readonly maxRenewalMs: unknown) {
    super(
      `withMaxLeaseRenewal() takes a number of milliseconds of 0 or more, but was given ${inspect(maxRenewalMs)}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
