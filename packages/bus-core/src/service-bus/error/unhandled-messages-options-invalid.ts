import { inspect } from '../../util/node-builtins'

/**
 * Thrown when the `discard` given to `withUnhandledMessages()` is anything but a boolean or a function, such as when
 * its name is misspelt. It would otherwise discard nothing, without saying so.
 */
export class UnhandledMessagesOptionsInvalid extends Error {
  readonly help =
    'Pass true to delete every message that has no handler, false to keep them, or a function that returns true for' +
    " those to delete, such as withUnhandledMessages({ discard: ({ $name }) => $name === 'my-app/order-archived' })."

  /**
   * @param discard the `discard` that was passed to `withUnhandledMessages()`
   */
  constructor(readonly discard: unknown) {
    super(
      `withUnhandledMessages() takes a discard of true, false or a function, but was given ${inspect(discard)}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
