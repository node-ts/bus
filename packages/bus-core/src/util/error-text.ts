const UNREADABLE = '(unreadable)'

/**
 * The text of an error
 */
export interface ErrorText {
  name: string
  message: string
  stack?: string
}

/**
 * Reads something from a value that handlers or senders control, where a getter, proxy or `toString` could throw
 */
export const readOr = <T>(read: () => T, fallback: T): T => {
  try {
    return read()
  } catch {
    return fallback
  }
}

const readString = (read: () => unknown): string | undefined => {
  const value = readOr(read, undefined)
  return typeof value === 'string' && value ? value : undefined
}

/**
 * Checks what an error is an instance of. Unlike `instanceof`, it doesn't throw on a revoked proxy.
 */
export const isInstanceOf = <T>(
  error: unknown,
  type: abstract new (...args: never[]) => T
): error is T => readOr(() => error instanceof type, false)

const isError = (error: unknown): error is Error => isInstanceOf(error, Error)

const classNameOf = (error: Error): string =>
  readString(() => error.constructor.name) ?? 'Error'

const messageOf = (error: unknown): string =>
  readOr(() => String(isError(error) ? error.message : error), UNREADABLE)

/**
 * Gets the text of anything that was thrown. It never throws, whatever the error contains: what can't be read as
 * text is replaced or left out.
 * @param error what was thrown
 * @returns its name, or its class when it has none of its own, its message, and its stack if it has one. Something
 * other than an `Error` is named `NonError`.
 */
export const errorTextOf = (error: unknown): ErrorText => {
  const message = messageOf(error)
  if (!isError(error)) {
    return { name: 'NonError', message }
  }
  const name = readString(() => error.name)
  const stack = readString(() => error.stack)
  return {
    // The bus' own errors don't set name, so it's always "Error"; the class name says what failed
    name: name && name !== 'Error' ? name : classNameOf(error),
    message,
    ...(stack ? { stack } : {})
  }
}

/**
 * Describes anything that was thrown in a line, to put in the message of another error. It never throws.
 * @param error what was thrown
 * @returns the class and message of an `Error`, or else the text of the value
 */
export const summarizeError = (error: unknown): string =>
  isError(error)
    ? `${classNameOf(error)}: ${messageOf(error)}`
    : messageOf(error)
