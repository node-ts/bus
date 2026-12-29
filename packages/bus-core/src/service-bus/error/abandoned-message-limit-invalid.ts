import { inspect } from '../../util/node-builtins'

/**
 * Thrown when `withAbandonedMessageLimit()` is given anything but a whole number of 1 or more, or `Infinity`
 */
export class AbandonedMessageLimitInvalid extends Error {
  readonly help =
    'Pass an integer of 1 or more, such as withAbandonedMessageLimit(10), or Infinity to turn the limit off. Number()' +
    " returns NaN for an environment variable that isn't set, so give it a default."

  /**
   * @param limit what was passed to `withAbandonedMessageLimit()`
   */
  constructor(readonly limit: unknown) {
    super(
      `withAbandonedMessageLimit() takes a positive integer or Infinity, but was given ${inspect(limit)}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
