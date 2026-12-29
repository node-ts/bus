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

const ignore = (): void => undefined

/**
 * Runs a schema, and handles the rejection of every promise that's created meanwhile. An async check or transform makes
 * one that the library may drop: Zod runs a schema again once it turns out to be async, and Valibot and ArkType leave
 * the promise of an async transform in the output. If it rejected, that would end the process, and the sender of a
 * message can choose values that make it.
 */
const validate = (schema: StandardSchema<any, object>, fields: object) => {
  const promises: Promise<unknown>[] = []
  // Not imported, so that an application can also be bundled for a browser with its message definitions
  const stop = globalThis.process
    ?.getBuiltinModule?.('node:v8')
    .promiseHooks.onInit(promise => void promises.push(promise)) as
    (() => void) | undefined
  try {
    return schema['~standard'].validate(fields) as unknown
  } finally {
    stop?.()
    promises.forEach(promise => void promise.then(undefined, ignore))
  }
}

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
    const result = validate(schema, fields)
    if (isPromise(result)) {
      // Zod also returns one when a transform throws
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
