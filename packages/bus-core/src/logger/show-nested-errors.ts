/**
 * How many levels deep `console.error` and `util.format` print an object. What's nested deeper is shown as `[Object]`.
 */
const PRINTED_DEPTH = 2

type SerializedError = { name: string; message: string; stack: string }

/**
 * Whether a value is an error as `serializeError` writes it
 */
const isSerializedError = (value: object): value is SerializedError => {
  const { name, message, stack } = value as Partial<SerializedError>
  return [name, message, stack].every(text => typeof text === 'string')
}

/**
 * Creates an error with only the text of a serialized one. Node.js prints that at any depth.
 */
const errorWithTextOf = ({ name, message, stack }: SerializedError): Error => {
  const error = new Error(message)
  const calls = stack.search(/\n\s+at /)
  // The name and message can have been set after the stack was made
  error.stack =
    stack.includes(name) && stack.includes(message)
      ? stack
      : `${name}: ${message}${calls === -1 ? '' : stack.slice(calls)}`
  return error
}

const isPlain = (value: object): boolean => {
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const show = (value: unknown, depth: number): unknown => {
  if (typeof value !== 'object' || value === null) {
    return value
  }
  if (depth > PRINTED_DEPTH) {
    return isSerializedError(value) ? errorWithTextOf(value) : value
  }
  if (Array.isArray(value)) {
    const shown = value.map(item => show(item, depth + 1))
    return shown.some((item, index) => item !== value[index]) ? shown : value
  }
  if (!isPlain(value)) {
    return value
  }
  const entries = Object.entries(value)
  const changed = entries
    .map(([key, item]) => [key, item, show(item, depth + 1)] as const)
    .filter(([, before, after]) => before !== after)
    .map(([key, , after]) => [key, after] as const)
  return changed.length ? { ...value, ...Object.fromEntries(changed) } : value
}

/**
 * Has Node.js print the errors in a log's context that are nested too deep for it, such as the one a handler threw in
 * the `rejections` of the bus' own. Only their name, message and stack are added: their other properties, and
 * everything else that's as deep, can hold the data of a message, and are left out as before.
 * @param meta the context of the log
 * @returns a copy to print, or the context itself if there's nothing to add
 */
export const showNestedErrors = (meta: object): object =>
  show(meta, 0) as object
