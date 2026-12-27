/**
 * Gets what JSON leaves out or writes as something else in a value itself, not looking inside it
 */
const unrestoredKind = (value: unknown): string | undefined => {
  if (typeof value === 'bigint') {
    return 'bigint'
  }
  if (value instanceof Date) {
    return 'Date'
  }
  if (value instanceof Map) {
    return 'Map'
  }
  if (value instanceof Set) {
    return 'Set'
  }
  if (value instanceof Error) {
    return 'Error'
  }
  // A Buffer or typed array: not walked, since each byte is a key
  return ArrayBuffer.isView(value) ? 'class instance' : undefined
}

/**
 * Finds what kind of value JSON can't restore inside an object. Each object is looked at once, so one that refers to
 * itself, which the in-memory queue can deliver, is safe.
 */
const findNestedKind = (
  value: object,
  seen: Set<object>
): string | undefined => {
  seen.add(value)
  for (const nested of Object.values(value) as unknown[]) {
    const kind =
      unrestoredKind(nested) ??
      (typeof nested === 'object' && nested !== null && !seen.has(nested)
        ? findNestedKind(nested, seen)
        : undefined)
    if (kind) {
      return kind
    }
  }
  return undefined
}

const PLAIN_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** A message class with an index signature has data for keys, so only a plain identifier is named */
const describeField = (name: string): string =>
  PLAIN_IDENTIFIER.test(name)
    ? name
    : "a field whose name isn't a plain identifier"

/**
 * Finds a value JSON can't restore in a message or workflow state. Only the message's own field is named, and only if
 * it's a plain identifier, since other keys can be data, such as email addresses, which mustn't be logged.
 * @param message the message or workflow state to look in
 * @returns the field and what it holds, such as `shippedAt (Date)`, or `lines (contains a Date)` when it's nested, or
 * `undefined` if there's none
 */
export const findUnrestoredValue = (message: object): string | undefined => {
  const seen = new Set<object>([message])
  for (const [name, value] of Object.entries(message) as [string, unknown][]) {
    const kind = unrestoredKind(value)
    if (kind) {
      return `${describeField(name)} (${kind})`
    }
    if (typeof value === 'object' && value !== null && !seen.has(value)) {
      const nestedKind = findNestedKind(value, seen)
      if (nestedKind) {
        return `${describeField(name)} (contains ${nestedKind === 'Error' ? 'an' : 'a'} ${nestedKind})`
      }
    }
  }
  return undefined
}
