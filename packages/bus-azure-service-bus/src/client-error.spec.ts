import { explainError } from './client-error'

describe('explainError', () => {
  describe('when the error can be changed', () => {
    const error = new Error('Not found.')
    let result: Error

    beforeAll(() => {
      result = explainError(error, 'Provision it')
    })

    it('should return the same error, with the explanation', () => {
      expect(result).toBe(error)
      expect(result.message).toEqual('Not found. Provision it')
      expect(result.stack).toContain('Not found. Provision it')
    })
  })

  describe('when the error cannot be changed', () => {
    it.each([
      ['a frozen one', Object.freeze(new Error('Not found'))],
      [
        'one with a read-only message',
        Object.defineProperty(new Error(), 'message', { value: 'Not found' })
      ],
      ['one without a message', { name: 'NotFoundException' } as Error]
    ])('should return %s as it is', (_, error) => {
      const message = error.message

      expect(explainError(error, 'Provision it')).toBe(error)
      expect(error.message).toEqual(message)
    })
  })
})
