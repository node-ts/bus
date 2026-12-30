import { inspect } from '../../util/node-builtins'

/**
 * Thrown when `withDelayedDelivery()` is given a `parkAfterRefusals` that isn't a whole number of 1 or more
 */
export class InvalidParkingLimit extends Error {
  readonly help =
    'Pass a whole number of 1 or more, such as withDelayedDelivery({ parkAfterRefusals: 300 }), which takes about a day, or leave' +
    " it out to never park a message. Number() returns NaN for an environment variable that isn't set, so give it a default."

  /**
   * @param limit the `parkAfterRefusals` that was passed to `withDelayedDelivery()`
   */
  constructor(readonly limit: unknown) {
    super(
      `withDelayedDelivery() takes a parkAfterRefusals that's a whole number of 1 or more, but was given ${inspect(limit)}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
