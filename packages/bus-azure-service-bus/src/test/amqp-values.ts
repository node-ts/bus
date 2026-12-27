import { createRequire } from 'node:module'

/**
 * The part of the client's AMQP library that builds a value of a given AMQP type
 */
interface AmqpTypes {
  Long: (bytes: Buffer) => unknown
  Ulong: (bytes: Buffer) => unknown
  Uuid: (bytes: Buffer) => unknown
  Decimal128: (bytes: Buffer) => unknown
  Double: (value: number) => unknown
  Timestamp: (value: number) => unknown
  Vbin8: (bytes: Buffer) => unknown
  wrap_symbol: (value: string) => unknown
  described: (descriptor: unknown, value: unknown) => unknown
}

// The client's own copy, since it's what encodes the values, and this package doesn't depend on it
const { types } = createRequire(require.resolve('@azure/service-bus'))(
  'rhea-promise'
) as { types: AmqpTypes }

/**
 * Makes the client send a value as it is, rather than as the AMQP type it picks for a JavaScript value. Its types
 * leave this out.
 */
const typed = (value: unknown): string =>
  ({ toRheaTyped: () => value }) as unknown as string

const int64 = (value: bigint): Buffer => {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64BE(BigInt.asUintN(64, value))
  return bytes
}

/**
 * Application property values of types JavaScript has none for, as senders on other platforms write them. They're
 * typed as strings to satisfy the client.
 */
export const amqpValue = {
  long: (value: bigint) => typed(types.Long(int64(value))),
  ulong: (value: bigint) => typed(types.Ulong(int64(value))),
  uuid: (value: string) =>
    typed(types.Uuid(Buffer.from(value.replaceAll('-', ''), 'hex'))),
  /**
   * A .NET `decimal`: `digits` with the decimal point moved `scale` places to the left
   */
  decimal: (digits: bigint, scale: number, negative = false) => {
    const bits =
      (negative ? 1n << 127n : 0n) | (BigInt(6176 - scale) << 113n) | digits
    const hex = bits.toString(16).padStart(32, '0')
    return typed(types.Decimal128(Buffer.from(hex, 'hex')))
  },
  double: (value: number) => typed(types.Double(value)),
  timestamp: (value: number) => typed(types.Timestamp(value)),
  /**
   * A .NET `DateTimeOffset`, which is a described `long` of its ticks
   */
  dateTimeOffset: (ticks: bigint) =>
    typed(
      types.described(
        types.wrap_symbol('com.microsoft:datetime-offset'),
        types.Long(int64(ticks))
      )
    )
}

/**
 * A binary message id or correlation id, as AMQP allows. The client only passes it on in an `AmqpAnnotatedMessage`,
 * since it checks the types of a `ServiceBusMessage`.
 */
export const amqpBinaryId = (value: string): string =>
  types.Vbin8(Buffer.from(value)) as string
