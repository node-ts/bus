import { SchemaMismatch } from '@node-ts/bus-messages'

/**
 * Thrown when a received message doesn't match its schema, before any handler is called. The message is dead-lettered
 * at once, without asking the recoverability policy, since a retry would fail the same way. It doesn't hold the issues
 * the schema found, only their number, since errors are logged and an issue can quote the message, or name keys that its
 * sender chose.
 */
export class ReceivedMessageSchemaMismatch extends Error {
  readonly help: string

  /**
   * How many issues the schema found, or 0 if it threw or returned a promise
   */
  readonly issueCount: number

  /**
   * @param messageName the `$name` of the message
   * @param mismatch how it doesn't match
   */
  constructor(
    readonly messageName: string,
    { reason, issueCount }: SchemaMismatch
  ) {
    super(`${messageName} doesn't match its schema: ${reason}`)
    this.issueCount = issueCount
    this.help =
      "The dead letter is the message as it arrived. To see the issues, run the definition's `schema['~standard'].validate()` on its body, without $name and $version. Their text can quote the message, so don't log it. If a newer version of the sender sent it, deploy the receiver's new schema and replay the message."

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
