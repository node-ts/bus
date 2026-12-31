/**
 * Thrown by `defaultRecoverability()` when something in its `unrecoverable` option can't be used to check the type of
 * an error, such as the `undefined` left by importing a class that no longer exists
 */
export class UnrecoverableErrorTypeInvalid extends Error {
  readonly help: string

  /**
   * @param position the index of the entry in `unrecoverable`, starting at 0
   * @param valueType the type of what's there instead, such as `undefined` or `object`
   */
  constructor(
    readonly position: number,
    readonly valueType: string
  ) {
    super(
      `unrecoverable[${position}] of defaultRecoverability() is not a class of error (its type is ${valueType})`
    )
    this.help =
      `Check what unrecoverable[${position}] refers to. An import of a class that has been removed or renamed is ` +
      'undefined, as is one from a circular import that has not loaded yet. Pass a class of error, or remove the entry.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
