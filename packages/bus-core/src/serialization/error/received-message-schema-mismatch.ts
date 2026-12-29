import { SchemaMismatch } from '@node-ts/bus-messages'

/**
 * Thrown when a received message doesn't match its schema, before any handler is called. The message is dead-lettered
 * at once, without asking the recoverability policy, since a retry would fail the same way. It doesn't hold the issues
 * the schema found, since errors are logged and the text of an issue can quote the message.
 */
export class ReceivedMessageSchemaMismatch extends Error {
  readonly help: string

  /**
   * How many issues the schema found, or 0 if it threw or returned a promise
   */
  readonly issueCount: number

  /**
   * The fields of the message that the issues are in, up to 10. Names that aren't plain identifiers are left out.
   */
  readonly fields: readonly string[]

  /**
   * @param messageName the `$name` of the message
   * @param mismatch how it doesn't match
   */
  constructor(
    readonly messageName: string,
    { reason, issueCount, fields }: SchemaMismatch
  ) {
    super(`${messageName} doesn't match its schema: ${reason}`)
    this.issueCount = issueCount
    this.fields = fields
    this.help =
      "The dead letter is the message as it arrived. To see the issues, run the definition's `schema['~standard'].validate()` on its body, without $name and $version. Their text can quote the message, so don't log it. If a newer version of the sender sent it, deploy the receiver's new schema and replay the message."

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
