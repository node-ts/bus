import { closeOrDestroy } from './close-or-destroy'

describe('closeOrDestroy', () => {
  const never = async () => new Promise<void>(() => undefined)

  describe('when destroying the connection throws', () => {
    const error = new Error('Already destroyed')
    const destroy = () => {
      throw error
    }

    it('should reject with the error if the time is already up', async () => {
      await expect(
        closeOrDestroy(never, destroy, AbortSignal.abort())
      ).rejects.toBe(error)
    })

    it('should reject with the error once the time is up', async () => {
      const outOfTime = new AbortController()
      const closing = closeOrDestroy(never, destroy, outOfTime.signal)
      outOfTime.abort()
      await expect(closing).rejects.toBe(error)
    })
  })
})
