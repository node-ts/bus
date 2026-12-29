import { inspect } from '../../util/node-builtins'

/**
 * Thrown when `withConcurrency()` is given anything but a positive integer. With `NaN`, such as from an environment
 * variable that isn't set, the bus would start and never read a message.
 */
export class ConcurrencyInvalid extends Error {
  readonly help =
    'Pass an integer of 1 or more, such as withConcurrency(10). Number() returns NaN for an environment variable that' +
    " isn't set, so give it a default, such as withConcurrency(Number(process.env.BUS_CONCURRENCY ?? 1))."

  /**
   * @param concurrency what was passed to `withConcurrency()`
   */
  constructor(readonly concurrency: unknown) {
    super(
      `withConcurrency() takes a positive integer, but was given ${inspect(concurrency)}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
