import {
  createMessageFailure,
  FAILURE_HEADER,
  fromFailureHeader,
  MessageFailure
} from '@node-ts/bus-core'
import {
  deliveryCountHeaderOf,
  fitDeadLetterHeaders,
  fitRetryHeaders,
  headersFit,
  pendingFailureOf
} from './copy-headers'
import { MAX_HEADERS, sizeOfHeaders } from './headers-size'

/**
 * What a replayed message needs
 */
const kept = {
  attributes: '{"tenant":"acme"}',
  stickyAttributes: '{"workflowId":"1"}',
  sentAt: '2026-01-01T00:00:00.000Z'
}
const deaths = {
  'x-death': [{ queue: 'x'.repeat(2_000), count: 1 }],
  'x-first-death-queue': 'orders',
  'x-last-death-queue': 'orders'
}

/**
 * Adds a header that leaves `room` bytes under the limit
 */
const fill = (
  headers: Record<string, unknown>,
  name: string,
  room: number
): Record<string, unknown> => {
  const empty = sizeOfHeaders({ ...headers, [name]: '' })
  return { ...headers, [name]: 'x'.repeat(MAX_HEADERS - empty - room) }
}

describe('copy headers', () => {
  let failure: MessageFailure

  beforeAll(() => {
    const error = new Error('m'.repeat(900))
    error.stack = 's'.repeat(4_000)
    failure = createMessageFailure(error, {
      failedAttempts: 3,
      endpoint: 'orders',
      messageId: '1'
    })
  })

  const failureOf = (headers: Record<string, unknown> | undefined) =>
    fromFailureHeader(headers?.[FAILURE_HEADER])

  describe('when a retry fits', () => {
    it('should keep every header other than what the broker wrote', () => {
      const headers = fill(kept, 'x-large', 100)
      expect(
        fitRetryHeaders({
          ...headers,
          ...deaths,
          'x-delivery-count': 2,
          'x-acquired-count': 2
        })
      ).toEqual(headers)
    })
  })

  describe('when a retry does not fit', () => {
    it('should return undefined', () => {
      expect(fitRetryHeaders(fill(kept, 'x-large', -1))).toBeUndefined()
    })
  })

  describe('when a dead letter fits', () => {
    it('should only add the failure', () => {
      const headers = { ...kept, ...deaths, 'x-tenant': 'acme' }
      const fitted = fitDeadLetterHeaders(headers, failure)
      expect(fitted?.headers).toEqual({
        ...headers,
        [FAILURE_HEADER]: JSON.stringify(failure)
      })
      expect(fitted?.dropped).toEqual([])
    })
  })

  describe.each([
    ['without what the broker wrote', 5_600, ['x-death'], 's', 900],
    ['without the stack', 1_500, ['x-death'], undefined, 900],
    ['with a short message', 500, ['x-death'], undefined, 100]
  ])(
    'when a dead letter only fits %s',
    (_name, room, droppedHeaders, stack, messageLength) => {
      let headers: Record<string, unknown> | undefined

      beforeAll(() => {
        headers = fitDeadLetterHeaders(
          { ...fill(kept, 'x-large', room), ...deaths },
          failure
        )?.headers
      })

      it('should leave out no more than that', () => {
        expect(headers).toMatchObject({ ...kept, droppedHeaders })
        expect(headers).toHaveProperty('x-large')
        expect(headers).not.toHaveProperty('x-first-death-queue')
        expect(failureOf(headers)?.error.stack?.[0]).toEqual(stack)
        expect(failureOf(headers)?.error.message).toHaveLength(messageLength)
      })

      it('should fit', () => {
        expect(headersFit(headers!)).toEqual(true)
      })
    }
  )

  describe('when a dead letter only fits without the headers of the sender', () => {
    it('should leave out the largest first, and name them', () => {
      const fitted = fitDeadLetterHeaders(
        {
          ...fill({ ...kept, 'x-small': 'a' }, 'x-largest', 5_100),
          'x-large': 'x'.repeat(5_000)
        },
        failure
      )
      expect(fitted?.headers).toMatchObject({
        ...kept,
        'x-small': 'a',
        'x-large': expect.any(String),
        droppedHeaders: ['x-largest']
      })
      expect(fitted?.dropped).toEqual(['x-largest'])
      expect(headersFit(fitted!.headers)).toEqual(true)
    })

    it('should add to the names of an earlier dead letter', () => {
      const fitted = fitDeadLetterHeaders(
        fill({ ...kept, droppedHeaders: ['x-before'] }, 'x-large', 10),
        failure
      )
      expect(fitted?.headers.droppedHeaders).toEqual(['x-before', 'x-large'])
    })

    it('should stop listing names after about 1 KB, but report them all', () => {
      const many = Object.fromEntries(
        Array.from({ length: 300 }, (_, i) => [
          `x-${'n'.repeat(40)}-${i}`,
          'x'.repeat(170)
        ])
      )
      const attributes = 'x'.repeat(62_000)
      const fitted = fitDeadLetterHeaders(
        { ...kept, attributes, ...many },
        failure
      )
      const listed = fitted?.headers.droppedHeaders as string[]
      expect(listed.at(-1)).toEqual('...')
      expect(Buffer.byteLength(listed.join())).toBeLessThan(1_010)
      expect(fitted!.dropped.length).toBeGreaterThan(listed.length)
      expect(headersFit(fitted!.headers)).toEqual(true)
      expect(fitted?.headers.attributes).toEqual(attributes)
    })
  })

  describe('when what a replay needs leaves no room for the failure', () => {
    it('should return undefined', () => {
      const headers = fill(
        { stickyAttributes: kept.stickyAttributes, sentAt: kept.sentAt },
        'attributes',
        100
      )
      expect(fitDeadLetterHeaders(headers, failure)).toBeUndefined()
    })
  })

  describe('when reading the failure of a dead letter that waits', () => {
    const headersWith = (
      deadLetterPending: unknown,
      header: unknown = JSON.stringify(failure)
    ) => ({ ...kept, [FAILURE_HEADER]: header, deadLetterPending })

    it('should return it if the marker is the time of the failure', () => {
      expect(pendingFailureOf(headersWith(failure.failedAt))).toEqual(failure)
    })

    it('should return undefined if there is no marker', () => {
      expect(pendingFailureOf(headersWith(undefined))).toBeUndefined()
    })

    it('should return undefined if the marker is for another failure', () => {
      expect(
        pendingFailureOf(headersWith('2025-01-01T00:00:00.000Z'))
      ).toBeUndefined()
    })

    it('should return undefined if neither has a time', () => {
      const { failedAt: _failedAt, ...withoutTime } = failure
      expect(
        pendingFailureOf(headersWith(undefined, JSON.stringify(withoutTime)))
      ).toBeUndefined()
    })

    it('should return undefined if the failure cannot be read', () => {
      expect(
        pendingFailureOf(headersWith(failure.failedAt, '{not json'))
      ).toBeUndefined()
    })
  })

  describe('when headers cannot be sent again', () => {
    let deep: unknown = 'leaf'
    for (let depth = 0; depth < 20_000; depth++) {
      deep = { nested: deep }
    }
    const unencodable = {
      'x-deep': deep,
      'x-nan': NaN,
      'x-typed': { '!': 'bogus' },
      'x-list': [{ '!': 'timestamp', value: 'now' }]
    }
    const encodable = {
      'x-time': { '!': 'timestamp', value: 1_700_000_000 },
      'x-price': { '!': 'decimal', value: { places: 2, digits: 100 } },
      'x-huge': 1e300
    }
    const headers = { ...kept, ...encodable, ...unencodable }
    const expected = {
      ...kept,
      ...encodable,
      droppedHeaders: Object.keys(unencodable)
    }

    it('should leave them out of a retry, and name them', () => {
      expect(fitRetryHeaders(headers)).toEqual(expected)
    })

    it('should leave them out of a dead letter, and name them', () => {
      const result = fitDeadLetterHeaders(headers, failure)!
      expect(result.dropped).toEqual(Object.keys(unencodable))
      expect(result.headers).toMatchObject(expected)
    })
  })

  describe('when droppedHeaders lists something other than names', () => {
    it('should leave it out of the list', () => {
      const result = fitDeadLetterHeaders(
        fill(
          { ...kept, droppedHeaders: [{ toString: 'x' }, 'x-old'] },
          'x-large',
          10
        ),
        failure
      )!
      expect(result.headers.droppedHeaders).toEqual(['x-old', 'x-large'])
    })
  })

  describe('when choosing the header that a broker counts deliveries in', () => {
    it.each([
      ['3.13.7', 'x-delivery-count'],
      ['4.2.9', 'x-delivery-count'],
      ['4.3.0', 'x-acquired-count'],
      ['4.10.0', 'x-acquired-count'],
      ['5.0.0', 'x-acquired-count']
    ])('should, for version %s, be %s', (version, header) => {
      expect(deliveryCountHeaderOf(version)).toEqual(header)
    })
  })
})
