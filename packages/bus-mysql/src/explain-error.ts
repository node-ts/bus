import { types } from 'util'

/**
 * What to put on an error that a driver threw
 */
export interface ErrorExplanation {
  /**
   * What failed and which setting to check. It goes in front of the driver's message.
   */
  summary: string
  /**
   * What to do about it
   */
  help: string
}

type ErrorDetails = Error & {
  code?: unknown
  help?: unknown
  errors?: unknown
}

/**
 * Checks for errors of Node.js itself too, which aren't instances of the `Error` of another realm, such as Jest's
 */
const isError = (error: unknown): error is ErrorDetails =>
  types.isNativeError(error) || error instanceof Error

/**
 * The driver's message. Node.js gives none when it tried several addresses, such as both of localhost's, but the errors
 * of each have one.
 */
const messageOf = ({ message, errors, code }: ErrorDetails): string => {
  if (message) {
    return message
  }
  const messages = Array.isArray(errors)
    ? errors.filter(isError).map(messageOf).filter(Boolean)
    : []
  return messages.join('; ') || (typeof code === 'string' ? code : '')
}

/**
 * Puts a new message in a stack, which has the one that the error was created with
 */
const replaceInStack = (
  stack: string,
  before: string,
  after: string
): string => {
  if (before && stack.includes(before)) {
    return stack.replace(before, () => after)
  }
  const [header] = stack.split(/\n\s+at /, 1)
  return `${header!.trimEnd().replace(/:$/, '')}: ${after}${stack.slice(header!.length)}`
}

/**
 * Removes the URL that Node.js keeps on the error for an invalid one, since it can have a password in it
 */
export const removeInvalidUrl = (error: unknown): void => {
  if (isError(error) && error.code === 'ERR_INVALID_URL') {
    Reflect.deleteProperty(error, 'input')
  }
}

/**
 * Makes the message of a driver's error say what failed, and gives it a `help`. It stays the same object, so that its
 * class, `code` and everything else on it can be relied on. What can't be changed, such as a frozen error or something
 * other than an `Error`, is left as it is, and so is an error that was explained before.
 *
 * bus-mysql, bus-postgres and bus-rabbitmq each have this file, since they also have to work with versions of bus-core without it.
 * @param error what the driver threw
 * @param explain says what to put on it. If it throws, the error is left as it is.
 */
export const explainError = (
  error: unknown,
  explain: () => ErrorExplanation
): void => {
  try {
    removeInvalidUrl(error)
    if (!isError(error) || error.help !== undefined) {
      return
    }
    const { summary, help } = explain()
    const { message: before, stack } = error
    if (before.startsWith(summary)) {
      return
    }
    const message = `${summary}: ${messageOf(error)}`
    const isChanged = Reflect.defineProperty(error, 'message', {
      value: message,
      enumerable: Object.prototype.propertyIsEnumerable.call(error, 'message'),
      configurable: true,
      writable: true
    })
    if (!isChanged) {
      return
    }
    if (typeof stack === 'string') {
      Reflect.set(error, 'stack', replaceInStack(stack, before, message))
    }
    Reflect.set(error, 'help', help)
  } catch {
    // An error that can't be read, such as a proxy that throws, is still the one to throw
  }
}
