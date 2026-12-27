/**
 * Finds a value JSON can't restore in a message or workflow state. Each object is looked at once, so a value that
 * refers to itself, which the in-memory queue can deliver, is safe.
 * @param value the message, workflow state or nested value to look in
 * @param path the path of `value`, ending in a `.`
 * @param seen the objects already looked at
 * @returns its path and what it is, such as `lines.0.shippedAt (Date)`, or `undefined` if there's none
 */
export const findUnrestoredValue = (
  value: object,
  path = '',
  seen = new Set<object>()
): string | undefined => {
  seen.add(value)
  for (const key of Object.keys(value)) {
    const field = (value as Record<string, unknown>)[key]
    if (typeof field === 'bigint') {
      return `${path}${key} (bigint)`
    }
    if (typeof field !== 'object' || field === null || seen.has(field)) {
      continue
    }
    if (field instanceof Date) {
      return `${path}${key} (Date)`
    }
    if (field instanceof Map) {
      return `${path}${key} (Map)`
    }
    if (field instanceof Set) {
      return `${path}${key} (Set)`
    }
    // A Buffer or typed array: not walked, since each byte is a key
    if (ArrayBuffer.isView(field)) {
      return `${path}${key} (class instance)`
    }
    const nested = findUnrestoredValue(field, `${path}${key}.`, seen)
    if (nested) {
      return nested
    }
  }
  return undefined
}
