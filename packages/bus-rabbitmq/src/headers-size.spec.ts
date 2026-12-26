import { dirname, join } from 'node:path'
import { sizeOfHeaders } from './headers-size'

// The encoder is internal to amqplib, and its size is what matters here
const { encodeTable } = jest.requireActual<{
  encodeTable: (
    buffer: Buffer,
    table: Record<string, unknown>,
    offset: number
  ) => number
}>(join(dirname(require.resolve('amqplib')), 'lib/codec.js'))

const encodedSize = (headers: Record<string, unknown>) =>
  encodeTable(Buffer.alloc(200_000), headers, 0)

describe('sizeOfHeaders', () => {
  describe.each<[string, Record<string, unknown>]>([
    ['no headers', {}],
    ['a string', { attributes: '{"id":1}' }],
    ['multi-byte text', { 'naïve-名前': 'größe 名前 🚌' }],
    ['a small number', { a: 1 }],
    ['a negative number', { a: -40_000 }],
    ['a large number', { a: 2 ** 52 }],
    ['a fraction', { a: 0.1 }],
    ['a boolean', { a: true, b: false }],
    ['null', { a: null }],
    ['undefined', { a: undefined, b: 1 }],
    ['a buffer', { a: Buffer.alloc(300) }],
    ['an array', { a: ['x', 1, null, ['y']] }],
    ['a typed value', { a: { '!': 'timestamp', value: 1 } }],
    [
      'the broker’s record of deaths',
      {
        'x-death': [
          {
            count: 3,
            exchange: '',
            queue: 'orders-retry-8ms',
            reason: 'expired',
            'routing-keys': ['orders-retry-8ms'],
            time: { '!': 'timestamp', value: 1_790_000_000 },
            'original-expiration': '8'
          }
        ],
        'x-first-death-reason': 'expired'
      }
    ]
  ])('with %s', (_name, headers) => {
    it('should never be lower than what amqplib encodes', () => {
      expect(sizeOfHeaders(headers)).toBeGreaterThanOrEqual(
        encodedSize(headers)
      )
    })
  })

  describe('with only strings', () => {
    it('should be exact', () => {
      const headers = { attributes: 'größe', sentAt: 'x'.repeat(60_000) }
      expect(sizeOfHeaders(headers)).toEqual(encodedSize(headers))
    })
  })
})
