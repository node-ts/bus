import { sizeInAmqp } from './size-in-amqp'

describe('sizeInAmqp', () => {
  // The sizes are those of the AMQP 1.0 type system, with a type code
  it.each<[string, unknown, number]>([
    ['a number, which may be a double', 1, 9],
    ['a bigint', 2n ** 63n, 9],
    ['a date', new Date(), 9],
    ['short text', 'x'.repeat(255), 257],
    ['long text', '漢'.repeat(100), 305],
    ['a buffer', Buffer.alloc(16), 18],
    ['bytes that are not a buffer', new Uint8Array(300), 305],
    ['a boolean', true, 2],
    ['a type the client does not give', Symbol('uuid'), 17]
  ])('should count %s as at least what it takes', (_, value, size) => {
    expect(sizeInAmqp(value)).toEqual(size)
  })

  it('should count the names and values of a map and of an object the same', () => {
    const entries = { a: 'x'.repeat(1_000), b: 1n }
    const size = sizeInAmqp(entries)
    expect(size).toBeGreaterThanOrEqual(3 + 1_005 + 3 + 9)
    expect(sizeInAmqp(new Map(Object.entries(entries)))).toEqual(size)
  })
})
