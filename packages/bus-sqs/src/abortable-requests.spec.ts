import { once } from 'node:events'
import { AbortableRequests } from './abortable-requests'

describe('AbortableRequests', () => {
  let sut: AbortableRequests
  let own: AbortController
  /**
   * The signal that the client was given with the last request
   */
  let received: AbortSignal

  /**
   * Sends a request with a signal of its own
   * @param answer answers it. By default it's only settled by its signal.
   */
  const send = async (
    answer = async (signal: AbortSignal): Promise<unknown> => {
      if (!signal.aborted) {
        await once(signal, 'abort')
      }
      throw signal.reason
    }
  ) => {
    const client = sut.through({
      send: async (_command: string, options: { abortSignal: AbortSignal }) => {
        received = options.abortSignal
        return answer(received)
      }
    })
    return client.send('command', { abortSignal: own.signal })
  }

  beforeEach(() => {
    sut = new AbortableRequests()
    own = new AbortController()
  })

  describe('when a request has a signal of its own', () => {
    it('should end once that is aborted, with its reason', async () => {
      const request = send()
      own.abort(new Error('too late'))
      await expect(request).rejects.toThrow('too late')
    })

    it('should end once every request is aborted', async () => {
      const request = send()
      sut.abort()
      await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    })

    it('should end at once if that was aborted before', async () => {
      own.abort(new Error('too late'))
      await expect(send()).rejects.toThrow('too late')
    })

    it('should end at once if every request was aborted before', async () => {
      sut.abort()
      await expect(send()).rejects.toMatchObject({ name: 'AbortError' })
    })
  })

  describe.each([
    ['answered', async () => 'answer'],
    ['refused', async () => Promise.reject(new Error('refused'))]
  ])('when a request with a signal of its own is %s', (_, answer) => {
    beforeEach(async () => {
      await send(answer).catch(() => undefined)
    })

    it('should not listen to either signal any more', () => {
      own.abort()
      sut.abort()
      expect(received.aborted).toEqual(false)
    })
  })
})
