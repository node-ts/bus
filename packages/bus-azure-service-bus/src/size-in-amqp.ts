/**
 * The most bytes Service Bus allows all the properties of a message to take, with those it sets itself. The emulator
 * accepts about 1.5 KB more when a message is dead-lettered, which isn't documented.
 */
export const MAX_PROPERTIES_BYTES = 65_536

/**
 * The most bytes a value takes in AMQP. Text and bytes follow a type code and their length. Any number is counted as
 * the largest there is, since one the client read as a whole number may have been sent as a `double`. A described
 * value, such as a .NET `TimeSpan`, is an instance of the client's own class, with a `value` and a `descriptor`.
 */
export const sizeInAmqp = (value: unknown): number => {
  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    const size = Buffer.byteLength(value)
    return size + (size > 255 ? 5 : 2)
  }
  if (typeof value === 'number' || value instanceof Date) {
    return 9
  }
  if (typeof value !== 'object' || value === null) {
    return 1
  }
  // A plain object may have a property of either name
  if ('value' in value && Object.getPrototypeOf(value) !== Object.prototype) {
    const descriptor = 'descriptor' in value ? value.descriptor : undefined
    return sizeInAmqp(value.value) + sizeInAmqp(descriptor)
  }
  return Object.entries(value).reduce(
    (total, [name, item]) => total + sizeInAmqp(name) + sizeInAmqp(item),
    0
  )
}
