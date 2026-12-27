import { errorTextOf, readOr } from './error-text'

/**
 * How many objects can be nested in each other. `JSON.stringify` runs out of stack on values nested thousands deep.
 */
const MAX_DEPTH = 100

/**
 * Roughly how many characters of JSON an error can take, so one that holds a lot of data, or refers to the same
 * objects many times, can't block the process or flood the logs
 */
const MAX_LENGTH = 1_000_000

/**
 * How long a single text can be, so a very long one leaves room for the rest of the error
 */
const MAX_TEXT_LENGTH = 200_000

/**
 * What a value counts towards `MAX_LENGTH` on top of its key and text
 */
const VALUE_LENGTH = 10

/**
 * Not enumerable on most errors, so they're read by name
 */
const TEXT_PROPERTIES = ['name', 'message', 'stack', 'code'] as const

/**
 * Objects whose `toJSON` is being called, so that one that calls `serializeError(this)` gets its properties rather
 * than calling itself for ever. An object is only here during that call, which is synchronous.
 */
const CALLING_TO_JSON = new WeakSet<object>()

const callToJson = (from: { toJSON: () => unknown }): unknown => {
  CALLING_TO_JSON.add(from)
  try {
    return from.toJSON()
  } finally {
    CALLING_TO_JSON.delete(from)
  }
}

const hasToJson = (from: object): from is { toJSON: () => unknown } =>
  'toJSON' in from && typeof from.toJSON === 'function'

/**
 * Shortens text by leaving out its middle, since a stack starts with the message and ends with the calls
 */
const truncate = (text: string, maxLength: number): string => {
  if (text.length <= maxLength) {
    return text
  }
  const end = Math.floor(maxLength / 2)
  const truncated = `[Truncated: ${text.length - end * 2} characters]`
  return end
    ? `${text.slice(0, end)}… ${truncated} …${text.slice(-end)}`
    : truncated
}

const createSerializer = () => {
  let remaining = MAX_LENGTH

  const spend = (length: number): void => {
    remaining = Math.max(0, remaining - length)
  }

  const writeText = (text: string): string => {
    const written = truncate(text, Math.min(remaining, MAX_TEXT_LENGTH))
    spend(written.length)
    return written
  }

  const writeProperties = (from: object, ancestors: object[]): unknown => {
    const source = from as Record<string, unknown>
    // Written first, so that however much data an error holds, its text is kept
    const texts = new Map<string, string>()
    for (const property of TEXT_PROPERTIES) {
      const text = source[property]
      if (typeof text === 'string') {
        texts.set(property, writeText(text))
      }
    }

    const to = (Array.isArray(from) ? [] : {}) as Record<string, unknown>
    const keys = Object.keys(from)
    for (const [index, key] of keys.entries()) {
      if (!remaining) {
        const left = `${keys.length - index} more`
        if (Array.isArray(to)) {
          to.push(`[Truncated: ${left}]`)
        } else {
          to['[Truncated]'] = left
        }
        break
      }
      const value = texts.get(key) ?? source[key]
      const name = truncate(key, MAX_TEXT_LENGTH)
      spend(name.length + VALUE_LENGTH)
      if (typeof value === 'function') {
        continue
      }
      to[name] = texts.has(key) ? value : write(value, ancestors)
    }
    for (const [property, text] of texts) {
      to[property] = text
    }
    return to
  }

  const writeObject = (from: object, ancestors: object[]): unknown => {
    if (ancestors.includes(from)) {
      return '[Circular]'
    }
    if (ancestors.length >= MAX_DEPTH) {
      return '[Truncated]'
    }
    if (Buffer.isBuffer(from)) {
      return '[object Buffer]'
    }
    const path = [...ancestors, from]
    if (!hasToJson(from) || CALLING_TO_JSON.has(from)) {
      return writeProperties(from, path)
    }
    const json = callToJson(from)
    // Like JSON.stringify, this doesn't call the toJSON of what toJSON returns
    return typeof json === 'object' && json !== null
      ? writeProperties(json, path)
      : write(json, path)
  }

  const write = (value: unknown, ancestors: object[]): unknown => {
    if (typeof value === 'string') {
      return writeText(value)
    }
    if (typeof value === 'bigint') {
      // JSON can't write a bigint
      return writeText(String(value))
    }
    if (typeof value !== 'object' || value === null) {
      return value
    }
    try {
      return writeObject(value, ancestors)
    } catch {
      return writeProperties(errorTextOf(value), ancestors)
    }
  }

  return write
}

/**
 * Turns anything that was thrown into a plain object to log, which JSON can write. It never throws, so logging a
 * failure can't stop the message that failed from being retried or dead-lettered:
 * - an object that can't be read, such as one with a getter or `toJSON` that throws, is replaced by its name, message
 * and stack.
 * - what's nested more than 100 levels deep, the middle of a text over 200,000 characters, and what's left after
 * about 1,000,000 characters are replaced by `[Truncated]` and how much was left out.
 * @param error what was thrown
 * @returns a plain object with the error's properties, or the value itself if it isn't an object
 * @example
 * logger.warn('Could not settle message', { error: serializeError(error) })
 */
export const serializeError = (error: unknown): unknown =>
  typeof error === 'function'
    ? readOr(() => `[Function: ${error.name || 'anonymous'}]`, '[Function]')
    : createSerializer()(error, [])
