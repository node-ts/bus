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
    ['an Error', { cause: new TypeError('a') }, 'cause (Error)'],
    [
      'a nested value',
      { order: { placed: { at } } },
      'order (contains a Date)'
    ],
    [
      'a value in an array',
      { lines: [{ price: 1 }, { price: 2n }] },
      'lines (contains a bigint)'
    ],
    [
      'a nested Error',
      { results: [{ error: new Error('a') }] },
      'results (contains an Error)'
    ]
  ])('should find %s', (_, value, expected) => {
    expect(findUnrestoredValue(value)).toEqual(expected)
  })

  it('should not name the keys of nested values, which can be personal data', () => {
    expect(
      findUnrestoredValue({ lastSeen: { 'someone@example.com': at } })
    ).toEqual('lastSeen (contains a Date)')
  })

  it.each<[string, object, string]>([
    [
      'a value',
      { 'someone@example.com': at },
      "a field whose name isn't a plain identifier (Date)"
    ],
    [
      'a nested value',
      { 'someone@example.com': { at } },
      "a field whose name isn't a plain identifier (contains a Date)"
    ]
  ])(
    'should not name a key of the message that is not an identifier, holding %s',
    (_, value, expected) => {
      expect(findUnrestoredValue(value)).toEqual(expected)
    }
  )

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
