import { serializeError as serializeWholeError } from 'serialize-error'
import { deeplyNested, unreadableErrors } from '../test'
import { serializeError } from './serialize-error'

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
