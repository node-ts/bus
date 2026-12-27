/**
 * The most bytes of headers a message can have. amqplib encodes them into a buffer of 64 KiB and silently cuts off the
 * rest, which the broker can't read, so it closes the connection.
 */
export const MAX_HEADERS = 65_535

/**
 * The most bytes of headers a message can be sent with. The other 8 KiB is room for what a retry or a dead letter adds:
 * its attempts, its failure and what the broker writes. Without it, a message could be sent that can't be retried or
 * dead-lettered.
 */
export const MAX_SENT_HEADERS = MAX_HEADERS - 8_192

/**
 * The most bytes AMQP allows for the name of a header, or a property such as `correlationId`
 */
export const MAX_SHORT_STRING_BYTES = 255

export const isShortString = (value: string): boolean =>
  Buffer.byteLength(value) <= MAX_SHORT_STRING_BYTES

const LENGTH_BYTES = 4
const TAG_BYTES = 1
/**
 * The most bytes a number, a boolean or null takes with its tag
 */
const MAX_SCALAR_BYTES = 9

const sizeOfValue = (value: unknown): number => {
  if (typeof value === 'string') {
    return TAG_BYTES + LENGTH_BYTES + Buffer.byteLength(value)
  }
  if (Buffer.isBuffer(value)) {
    return TAG_BYTES + LENGTH_BYTES + value.length
  }
  if (Array.isArray(value)) {
    return value.reduce<number>(
      (size, item) => size + sizeOfValue(item),
      TAG_BYTES + LENGTH_BYTES
    )
  }
  if (typeof value === 'object' && value !== null) {
    return TAG_BYTES + sizeOfHeaders(value as Record<string, unknown>)
  }
  return MAX_SCALAR_BYTES
}

/**
 * Works out how many bytes amqplib encodes headers into, or a few more, since it counts every number as the largest
 * @param headers the headers of a message
 * @returns their encoded size, which is never lower than the real one
 */
export const sizeOfHeaders = (headers: Record<string, unknown>): number =>
  Object.entries(headers)
    .filter(([, value]) => value !== undefined)
    .reduce(
      (size, [name, value]) =>
        // A name has a length of one byte
        size + 1 + Buffer.byteLength(name) + sizeOfValue(value),
      LENGTH_BYTES
    )
