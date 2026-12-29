import type { SchemaMismatch } from '../apply-schema'

/**
 * Thrown when a message is created with fields that don't match its schema, before it's sent. It doesn't hold the
 * issues the schema found, only their number, since errors are logged and an issue can quote the message, or name keys
 * that its sender chose.
 */
export class MessageSchemaMismatch extends Error {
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
      "Pass the schema's input, such as an ISO string where it returns a Date. To see the issues, run the definition's `schema['~standard'].validate()` on the fields. Their text can quote the message, so don't log it."

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
