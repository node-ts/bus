import { serializeError as serializeWholeError } from 'serialize-error'
import { HandlerDispatchRejected } from '../handler/error'
import { deeplyNested, unreadableErrors } from '../test'
import { WorkflowHandlerFailed } from '../workflow/error'
import { serializeError } from './serialize-error'

class ValidationFailed extends Error {
  readonly issues = Array.from({ length: 120 }, (_, i) => ({
    code: 'invalid_type',
    path: ['items', i, 'price'],
    expected: { type: 'number', min: 0 },
    receivedAt: new Date(0)
  }))
}

const circularError = () => {
  const error = new Error('Failed') as Error & { self: unknown }
  error.self = { error }
  return error
}

/**
 * Errors as services usually throw them, which have to be logged whole
 */
const ordinaryErrors: { name: string; create: () => unknown }[] = [
  {
    name: 'an error with 120 validation issues',
    create: () => new ValidationFailed('Order is invalid')
  },
  {
    name: 'the rejection of a workflow handler',
    create: () =>
      new HandlerDispatchRejected([
        new WorkflowHandlerFailed(
          'Fulfilment',
          'workflow-id',
          'place-order',
          new ValidationFailed('Order is invalid')
        ),
        new TypeError('Bad type')
      ])
  },
  {
    name: 'an AggregateError',
    create: () =>
      Object.assign(new AggregateError([new Error('One')], 'Several failed'), {
        reasons: [new Error('One'), new RangeError('Two')]
      })
  },
  {
    name: 'an error with every kind of field',
    create: () =>
      Object.assign(new Error('Failed'), {
        code: 'E_FAILED',
        name: 'CustomName',
        nothing: null,
        missing: undefined,
        retryable: false,
        count: 3,
        date: new Date(0),
        map: new Map([['a', 1]]),
        buffer: Buffer.from('body'),
        bytes: new Uint8Array([1, 2]),
        list: [1, undefined, () => undefined, 'text'],
        callback: () => undefined,
        config: { toJSON: () => ({ url: '/orders', at: new Date(0) }) }
      })
  },
  { name: 'an error that contains itself', create: circularError },
  {
    name: 'an error with a 150,000 character response',
    create: () =>
      Object.assign(new Error('Failed'), { response: 'r'.repeat(150_000) })
  },
  { name: 'a plain object', create: () => ({ status: 500, body: { a: [] } }) },
  { name: 'a function', create: () => function failed() {} }
]

describe('serializeError', () => {
  describe('when an error can be serialized whole', () => {
    it('should keep its properties and nested errors', () => {
      const error = Object.assign(new TypeError('Failed'), {
        code: 'E_FAILED',
        rejections: Array.from({ length: 20 }, (_, i) => new Error(`${i}`))
      })
      expect(serializeError(error)).toEqual(serializeWholeError(error))
    })
  })

  describe.each(ordinaryErrors)('when it is given $name', ({ create }) => {
    it('should log the same JSON as serialize-error does', () => {
      const error = create()
      expect(JSON.stringify(serializeError(error))).toEqual(
        JSON.stringify(serializeWholeError(error))
      )
    })
  })

  describe('when an error has a very long message', () => {
    let error: Error
    let sut: { message: string; stack: string }

    beforeAll(() => {
      error = new Error(`Start ${'m'.repeat(20_000_000)} end`)
      sut = serializeError(new HandlerDispatchRejected([error])) as typeof sut
    })

    it('should limit what is logged', () => {
      expect(JSON.stringify(sut).length).toBeLessThan(1_100_000)
    })

    it('should keep both ends of the text, and say how much was cut', () => {
      const { message, stack } = serializeError(error) as typeof sut
      expect(message).toMatch(
        /^Start m+… \[Truncated: \d+ characters\] …m+ end$/
      )
      expect(stack).toContain('serialize-error.spec.ts')
    })
  })

  describe('when an error has more data than the limit', () => {
    it('should keep its text, and say how many values were left out', () => {
      const sut = serializeError(
        Object.assign(new TypeError('Failed'), {
          data: Array.from({ length: 1_000_000 }, (_, i) => ({ i })),
          last: true
        })
      ) as { data: unknown[] }
      expect(sut).toMatchObject({
        name: 'TypeError',
        message: 'Failed',
        stack: expect.stringContaining('serialize-error.spec.ts'),
        '[Truncated]': '1 more'
      })
      expect(sut.data[0]).toEqual({ i: 0 })
      expect(sut.data.at(-1)).toMatch(/^\[Truncated: \d+ more\]$/)
      expect(JSON.stringify(sut).length).toBeLessThan(1_500_000)
    })
  })

  describe('when the limit is reached at any point in a list', () => {
    it.each(Array.from({ length: 12 }, (_, i) => i))(
      'should count every value it leaves out (offset %i)',
      offset => {
        const { data } = serializeError({
          pad: 'p'.repeat(offset),
          data: Array.from({ length: 200_000 }, () => 1)
        }) as { data: unknown[] }
        const left = /^\[Truncated: (\d+) more\]$/.exec(String(data.at(-1)))
        expect(data.length - 1 + Number(left?.[1])).toEqual(200_000)
        expect(Object.keys(data)).toHaveLength(data.length)
      }
    )
  })

  describe('when an error refers to the same objects many times', () => {
    it('should limit what is logged', () => {
      let shared: object = {}
      for (let level = 0; level < 60; level++) {
        shared = { left: shared, right: shared }
      }
      const sut = serializeError(Object.assign(new Error('Failed'), { shared }))
      const json = JSON.stringify(sut)
      expect(json.length).toBeLessThan(3_000_000)
      expect(json).toContain('[Truncated]')
    })
  })

  describe('when the toJSON of an error serializes the error', () => {
    it('should return its properties', () => {
      const error: Error = Object.assign(new TypeError('Failed'), {
        code: 'E_FAILED',
        toJSON: () => serializeError(error)
      })
      expect(serializeError(error)).toEqual({
        name: 'TypeError',
        message: 'Failed',
        stack: error.stack,
        code: 'E_FAILED'
      })
    })
  })

  describe('when an error has a bigint', () => {
    it('should write it as text, which JSON can write', () => {
      const error = Object.assign(new Error('Failed'), { id: 12n })
      expect(serializeError(error)).toMatchObject({ id: '12' })
    })
  })

  describe('when one of several nested errors cannot be read', () => {
    it('should keep its text and the rest of the error', () => {
      const unreadable = Object.assign(new RangeError('Unreadable'), {
        toJSON: () => {
          throw new Error('toJSON failed')
        }
      })
      const error = Object.assign(new Error('Failed'), {
        code: 'E_FAILED',
        errors: [unreadable, new TypeError('Readable')]
      })
      expect(serializeError(error)).toMatchObject({
        message: 'Failed',
        code: 'E_FAILED',
        errors: [
          { name: 'RangeError', message: 'Unreadable' },
          { name: 'TypeError', message: 'Readable' }
        ]
      })
    })
  })

  describe('when something other than an object was thrown', () => {
    it('should return it as it is', () => {
      expect(serializeError('failed')).toEqual('failed')
      expect(serializeError(undefined)).toBeUndefined()
    })
  })

  describe('when an error has deeply nested data', () => {
    it('should keep its text, and as much of the data as JSON can write', () => {
      const error = Object.assign(new TypeError('Failed'), {
        data: deeplyNested()
      })
      const sut = serializeError(error)
      expect(sut).toMatchObject({ name: 'TypeError', message: 'Failed' })
      expect(JSON.stringify(sut)).toContain('"data":[[[')
    })
  })

  describe('when an error has a getter that throws', () => {
    it('should keep its name, message and stack', () => {
      const error = Object.defineProperty(new TypeError('Failed'), 'data', {
        enumerable: true,
        get: () => {
          throw new Error('Getter failed')
        }
      })
      expect(serializeError(error)).toEqual({
        name: 'TypeError',
        message: 'Failed',
        stack: error.stack
      })
    })
  })

  describe.each(unreadableErrors)('when it is given $name', ({ create }) => {
    it('should return something JSON can write', () => {
      expect(() => JSON.stringify(serializeError(create()))).not.toThrow()
    })
  })
})
