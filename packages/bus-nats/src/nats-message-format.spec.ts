import { headers as createHeaders } from '@nats-io/transport-node'
import {
  FAILURE_HEADER,
  fromFailureHeader,
  MessageFailure,
  MessageNotSendable,
  TransportHeaderReserved
} from '@node-ts/bus-core'
import {
  assertPayloadFits,
  ATTRIBUTES_HEADER,
  FAILED_ATTEMPTS_HEADER,
  readAttributes,
  readCount,
  readHeaders,
  toDeadLetterHeaders,
  toNatsHeaders,
  toRetryHeaders
} from './nats-message-format'

const MAX_PAYLOAD = 1024 * 1024
const NAME = 'test/message'

const failure: MessageFailure = {
  error: { name: 'Failed', message: 'it failed', stack: 'at a line' },
  endpoint: 'orders',
  failedAttempts: 3,
  failedAt: new Date(0).toISOString()
} as unknown as MessageFailure

/**
 * The headers of a message as they're received
 */
const received = (values: Record<string, string>) =>
  new Map(Object.entries(values).map(([name, value]) => [name, [value]]))

describe('toNatsHeaders', () => {
  describe('when writing attributes and headers', () => {
    const written = readHeaders(
      toNatsHeaders(
        NAME,
        {
          messageId: 'id',
          attributes: { name: 'Zoë\n' },
          stickyAttributes: {}
        },
        { 'x-trace': 'abc', 'x-number': 1 }
      )
    )

    it('should be read back the same', () => {
      expect(readAttributes(written)).toEqual({
        messageId: 'id',
        attributes: { name: 'Zoë\n' },
        stickyAttributes: {}
      })
      expect(written.get('x-trace')).toEqual(['abc'])
      expect(written.get('x-number')).toEqual(['1'])
    })
  })

  it.each([
    'Nats-Rollup',
    'nats-msg-id',
    'NATS-Schedule',
    'bus-attributes',
    'Bus-Failure',
    'bus-failed-attempts'
  ])('should refuse the header %s, which it or NATS acts on', name => {
    expect(() => toNatsHeaders(NAME, undefined, { [name]: 'all' })).toThrow(
      TransportHeaderReserved
    )
  })

  it.each([
    ['an empty name', { '': 'a' }],
    ['a space in its name', { 'a b': 'a' }],
    ['a colon in its name', { 'a:b': 'a' }],
    ['a line break in its value', { a: 'b\r\nNats-Rollup: all' }],
    ['a value that is too large', { a: 'x'.repeat(64 * 1024) }]
  ])('should refuse a header with %s', (_, headers) => {
    expect(() => toNatsHeaders(NAME, undefined, headers)).toThrow(
      MessageNotSendable
    )
  })

  it('should name the largest attribute when they are too large, and not show it', () => {
    let error: Error | undefined
    try {
      toNatsHeaders(
        NAME,
        {
          attributes: { small: 'a', large: 'secret'.repeat(20_000) },
          stickyAttributes: {}
        },
        {}
      )
    } catch (e) {
      error = e as Error
    }
    expect(error).toBeInstanceOf(MessageNotSendable)
    expect(error!.message).toContain('"large"')
    expect(error!.message).not.toContain('secret')
  })
})

describe('assertPayloadFits', () => {
  const headers = toNatsHeaders(NAME, undefined, {})

  it('should leave room for the headers of a copy', () => {
    const body = 'x'.repeat(MAX_PAYLOAD - 9 * 1024)
    assertPayloadFits(NAME, headers, body, MAX_PAYLOAD)
    const copy = toDeadLetterHeaders(
      readHeaders(headers),
      Buffer.from(body),
      failure,
      MAX_PAYLOAD
    )
    expect(copy?.dropped).toEqual(0)
  })

  it('should refuse one that does not', () => {
    expect(() =>
      assertPayloadFits(NAME, headers, 'x'.repeat(MAX_PAYLOAD), MAX_PAYLOAD)
    ).toThrow(MessageNotSendable)
  })
})

describe('toRetryHeaders', () => {
  it('should leave out what NATS acts on, and write its counts again', () => {
    const copy = toRetryHeaders(
      received({
        [ATTRIBUTES_HEADER]: '{}',
        [FAILED_ATTEMPTS_HEADER]: '1',
        [FAILURE_HEADER]: '{}',
        'Nats-Msg-Id': 'id',
        'Nats-Schedule-Next': 'purge',
        'x-trace': 'abc'
      }),
      Buffer.from('{}'),
      { failedAttempts: 2, abandonedDeliveries: 1 },
      MAX_PAYLOAD
    )
    expect(Object.fromEntries(readHeaders(copy))).toEqual({
      [ATTRIBUTES_HEADER]: ['{}'],
      [FAILED_ATTEMPTS_HEADER]: ['2'],
      'bus-abandoned-deliveries': ['1'],
      'x-trace': ['abc']
    })
  })

  it('should write no counts for one that starts again', () => {
    const copy = toRetryHeaders(
      received({ [FAILED_ATTEMPTS_HEADER]: '9' }),
      Buffer.from('{}'),
      undefined,
      MAX_PAYLOAD
    )
    expect([...readHeaders(copy).keys()]).toEqual([])
  })

  it('should have none for a body that leaves no room', () => {
    expect(
      toRetryHeaders(
        received({}),
        Buffer.alloc(MAX_PAYLOAD),
        undefined,
        MAX_PAYLOAD
      )
    ).toBeUndefined()
  })
})

describe('toDeadLetterHeaders', () => {
  const large = 'x'.repeat(30 * 1024)

  it('should add the failure', () => {
    const copy = toDeadLetterHeaders(
      received({ 'x-trace': 'abc' }),
      Buffer.from('{}'),
      failure,
      MAX_PAYLOAD
    )
    const headers = readHeaders(copy!.headers)
    expect(copy!.dropped).toEqual(0)
    expect(headers.get('x-trace')).toEqual(['abc'])
    expect(fromFailureHeader(headers.get(FAILURE_HEADER)![0])).toMatchObject({
      failedAttempts: 3,
      error: { name: 'Failed' }
    })
  })

  it('should leave out the largest header when they do not all fit, and never the attributes', () => {
    const copy = toDeadLetterHeaders(
      received({
        [ATTRIBUTES_HEADER]: JSON.stringify({ attributes: { large } }),
        'x-large': large,
        'x-larger': `${large}x`,
        'x-small': 'abc'
      }),
      Buffer.from('{}'),
      failure,
      MAX_PAYLOAD
    )
    const headers = readHeaders(copy!.headers)
    expect(copy!.dropped).toEqual(1)
    expect([...headers.keys()].sort()).toEqual([
      ATTRIBUTES_HEADER,
      FAILURE_HEADER,
      'x-large',
      'x-small'
    ])
  })

  it('should have none for a body that leaves no room', () => {
    expect(
      toDeadLetterHeaders(
        received({}),
        Buffer.alloc(MAX_PAYLOAD),
        failure,
        MAX_PAYLOAD
      )
    ).toBeUndefined()
  })
})

describe('readAttributes', () => {
  it.each(['not json', 'null', '1', '"text"', '[]', '{}'])(
    'should be empty for %j',
    value => {
      expect(readAttributes(received({ [ATTRIBUTES_HEADER]: value }))).toEqual({
        attributes: {},
        stickyAttributes: {}
      })
    }
  )
})

describe('readCount', () => {
  it.each([
    ['3', 3],
    ['-1', 0],
    ['1.5', 0],
    ['many', 0],
    ['1e999', 0]
  ])('should read %j as %d', (value, expected) => {
    expect(readCount(received({ count: value }), 'count')).toEqual(expected)
  })

  it('should read all the headers of a message that has none', () => {
    expect(readHeaders(undefined).size).toEqual(0)
    expect(readHeaders(createHeaders()).size).toEqual(0)
  })
})
