/**
 * The most bytes Service Bus allows all the properties of a message to take, with those it sets itself. The emulator
 * accepts about 1.5 KB more when a message is dead-lettered, which isn't documented.
 */
export const MAX_PROPERTIES_BYTES = 65_536

/**
 * The most bytes a value of a fixed length takes, such as a uuid, with its type code
 */
const MAX_FIXED_BYTES = 17

/**
 * The most bytes a value takes in AMQP. Text and bytes follow a type code and their length. Any number is counted as
 * the largest there is, since one the client read as a whole number may have been sent as a `double`. A described
 * value, such as a .NET `TimeSpan`, is an instance of the client's own class, with a `value` and a `descriptor`. A type
 * the client doesn't give now is counted as the largest it could be.
 */
export const sizeInAmqp = (value: unknown): number => {
  if (value === undefined || value === null) {
    return 1
  }
  if (typeof value === 'string' || value instanceof Uint8Array) {
    const size = Buffer.byteLength(value)
    return size + (size > 255 ? 5 : 2)
  }
  if (typeof value === 'boolean') {
    return 2
  }
  if (
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof Date
  ) {
    return 9
  }
  if (typeof value !== 'object') {
    return MAX_FIXED_BYTES
  }
  // A plain object may have a property of either name
  if ('value' in value && Object.getPrototypeOf(value) !== Object.prototype) {
    const descriptor = 'descriptor' in value ? value.descriptor : undefined
    return sizeInAmqp(value.value) + sizeInAmqp(descriptor)
  }
  const entries: [unknown, unknown][] =
    value instanceof Map ? [...value] : Object.entries(value)
  return entries.reduce(
    (total, [name, item]) => total + sizeInAmqp(name) + sizeInAmqp(item),
    MAX_FIXED_BYTES
  )
}
