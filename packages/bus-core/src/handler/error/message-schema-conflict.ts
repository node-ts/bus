/**
 * Thrown when handlers or workflows of a bus are registered with two declarations of the same message that don't have
 * the same schema, so it's ambiguous which one its messages should match
 */
export class MessageSchemaConflict extends Error {
  readonly help: string

  /**
   * @param messageName the `$name` both declare
   */
  constructor(readonly messageName: string) {
    super(
      `Two declarations of ${messageName} are registered with different schemas, or only one of them with a schema`
    )
    this.help =
      'Declare each message once, and import that declaration wherever the message is handled. If they are two messages, give each a unique $name.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
