import { findUnrestoredValue } from './find-unrestored-value'

describe('findUnrestoredValue', () => {
  const at = new Date()

  it.each<[string, object, string]>([
    ['a Date', { at }, 'at (Date)'],
    ['a Map', { totals: new Map() }, 'totals (Map)'],
    ['a Set', { tags: new Set() }, 'tags (Set)'],
    ['a bigint', { price: 1n }, 'price (bigint)'],
    ['a Buffer', { file: Buffer.from('a') }, 'file (class instance)'],
    ['a typed array', { file: new Uint8Array(1) }, 'file (class instance)'],
    ['a nested value', { order: { placed: { at } } }, 'order.placed.at (Date)'],
    [
      'a value in an array',
      { lines: [{ price: 1 }, { price: 2n }] },
      'lines.1.price (bigint)'
    ]
  ])('should find %s', (_, value, expected) => {
    expect(findUnrestoredValue(value)).toEqual(expected)
  })

  it('should find nothing in what JSON restores', () => {
    expect(
      findUnrestoredValue({
        id: 'a',
        count: 1,
        paid: true,
        none: null,
        missing: undefined,
        lines: [{ sku: 'b' }, ['c']]
      })
    ).toBeUndefined()
  })

  it('should look past a value that refers to itself twice', () => {
    const value: Record<string, unknown> = { id: 'a' }
    value.self = value
    value.parent = { child: value }
    expect(findUnrestoredValue(value)).toBeUndefined()
    value.at = at
    expect(findUnrestoredValue(value)).toEqual('at (Date)')
  })
})
