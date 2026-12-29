import { StandardSchema, StandardSchemaIssue } from './standard-schema'

/**
 * How a message doesn't match its schema, without any of its values
 */
export interface SchemaMismatch {
  /**
   * What's wrong, which ends the error's message, such as `2 issues, in orderId and lines`
   */
  readonly reason: string

  /**
   * How many issues the schema found, or 0 if it threw or returned a promise
   */
  readonly issueCount: number

  /**
   * The fields of the message that the issues are in, up to 10
   */
  readonly fields: readonly string[]
}

const MAX_FIELDS = 10

/** Other keys can be data, such as an email address in a record, which mustn't be logged */
const PLAIN_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/

/**
 * The message's own fields that issues are in. The rest of an issue isn't used: its text can quote the value, and its
 * path can have the keys of a record.
 */
const fieldsOf = (issues: ReadonlyArray<StandardSchemaIssue>): string[] => {
  const fields = new Set<string>()
  for (const { path } of issues) {
    const segment = path?.[0]
    const field = typeof segment === 'object' ? segment.key : segment
    if (typeof field === 'string' && PLAIN_IDENTIFIER.test(field)) {
      fields.add(field)
    }
    if (fields.size === MAX_FIELDS) {
      break
    }
  }
  return [...fields]
}

const listOf = (names: string[]): string =>
  names.length > 1
    ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`
    : names.join()

const mismatchOf = (
  issues: ReadonlyArray<StandardSchemaIssue>
): SchemaMismatch => {
  const fields = fieldsOf(issues)
  const count = `${issues.length} issue${issues.length === 1 ? '' : 's'}`
  return {
    reason: fields.length ? `${count}, in ${listOf(fields)}` : count,
    issueCount: issues.length,
    fields
  }
}

const unusable = (reason: string): { mismatch: SchemaMismatch } => ({
  mismatch: { reason, issueCount: 0, fields: [] }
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
      return { mismatch: mismatchOf(issues) }
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return unusable("its schema's output isn't an object")
    }
    return {
      // A new object, since the schema can freeze its output
      output: {
        ...value,
        ...('$name' in message ? { $name } : {}),
        ...('$version' in message ? { $version } : {})
      }
    }
  } catch {
    // The error isn't kept, since its text can quote the value
    return unusable('its schema threw')
  }
}
