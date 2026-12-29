/**
 * Thrown when `defineCommand` or `defineEvent` is given something else than a schema where one goes, or a schema where
 * its options go. The message would otherwise be declared without a schema, and never be checked.
 */
export class MessageSchemaNotRecognized extends Error {
  readonly help: string

  /**
   * @param messageName the `$name` of the message
   * @param problem what's wrong with what was passed
   */
  constructor(
    readonly messageName: string,
    readonly problem: string
  ) {
    super(`The schema of ${messageName} can't be used: ${problem}`)
    this.help =
      "Pass a schema of a library that implements Standard Schema in the second call, as in defineCommand('my-app/place-order')(schema). If it's undefined, the module that exports it probably hasn't finished loading, because of a circular import."

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
