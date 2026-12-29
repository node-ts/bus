import { StandardSchema, StandardSchemaIssue } from './standard-schema'

/**
 * How a message doesn't match its schema, without any of its values or keys
 */
export interface SchemaMismatch {
  /**
   * What's wrong, which ends the error's message, such as `2 issues`
   */
  readonly reason: string

  /**
   * How many issues the schema found, or 0 if it threw or returned a promise
   */
  readonly issueCount: number
}

const unusable = (reason: string): { mismatch: SchemaMismatch } => ({
  mismatch: { reason, issueCount: 0 }
})

const isPromise = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown> | undefined)?.then === 'function'

/**
 * Runs a message's schema on its fields. The schema never sees `$name` and `$version`, since a strict one would reject
 * them, and the output gets those of the message.
 * @param schema the schema the message is declared with
 * @param message the message, as it was created or received
 * @returns the message with the schema's output as its fields, or how it doesn't match
 * @internal
 */
export const applySchema = (
  schema: StandardSchema<any, object>,
  message: object
): { output: object } | { mismatch: SchemaMismatch } => {
  const { $name, $version, ...fields } = message as Record<string, unknown>
  try {
    const result: unknown = schema['~standard'].validate(fields)
    if (isPromise(result)) {
      // Zod also returns one that rejects when a transform throws. Unhandled, that would end the process.
      result.then(undefined, () => undefined)
      return unusable(
        "its schema returned a promise, so it's async or one of its transforms threw"
      )
    }
    const { issues, value } = result as {
      issues?: ReadonlyArray<StandardSchemaIssue>
      value?: unknown
    }
    if (issues) {
      // Only their number: their text can quote the value, and their paths can have keys that the sender chose
      const { length } = issues
      return {
        mismatch: {
          reason: `${length} issue${length === 1 ? '' : 's'}`,
          issueCount: length
        }
      }
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return unusable("its schema's output isn't an object")
    }
    // A new object, since the schema can freeze its output
    return { output: { ...value, $name, $version } }
  } catch {
    // The error isn't kept, since its text can quote the value
    return unusable('its schema threw')
  }
}
