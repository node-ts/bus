import { RequestTracker, RequestTrackerOptions } from './request-tracker'

const REASON = 'The store does not work'

describe('RequestTracker', () => {
  let sut: RequestTracker
  let answeredAt: Date | undefined

  const create = (options: Partial<RequestTrackerOptions> = {}) => {
    answeredAt = undefined
    sut = new RequestTracker({
      reason: REASON,
      lastAnswer: () => answeredAt,
      ...options
    })
  }

  const succeed = async () => sut.track(async () => 'answer')

  const fail = async (error: unknown = new Error('no')) =>
    sut.track(async () => Promise.reject(error)).catch(() => undefined)

  /**
   * Starts a request that waits until it's told how to end
   */
  const begin = () => {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const ended = sut.track(async () => promise).catch(() => undefined)
    return {
      succeed: async () => {
        resolve()
        await ended
      },
      fail: async () => {
        reject(new Error('gave up'))
        await ended
      }
    }
  }

  const wait = (ms: number) => jest.advanceTimersByTime(ms)

  beforeEach(() => {
    jest.useFakeTimers()
    create()
  })

  afterEach(() => jest.useRealTimers())

  describe('when nothing has been requested', () => {
    it('should not know', () => {
      expect(sut.health).toEqual({ status: 'unknown' })
    })
  })

  describe('when a request is answered', () => {
    it('should be up since then', async () => {
      const at = new Date()
      await succeed()
      wait(60_000)
      expect(sut.health).toEqual({ status: 'up', answeredAt: at })
    })

    it('should pass on the answer', async () => {
      await expect(succeed()).resolves.toEqual('answer')
    })
  })

  describe('when one request fails', () => {
    it('should pass on the error', async () => {
      const error = new Error('no')
      await expect(sut.track(async () => Promise.reject(error))).rejects.toBe(
        error
      )
    })

    it('should never be down for it, however long ago it was', async () => {
      await succeed()
      await fail()
      wait(60_000)
      expect(sut.health.status).toEqual('up')
      expect(sut.isFailing).toEqual(true)
    })
  })

  describe('when requests go on failing', () => {
    it('should be down once a second fails 5 seconds after the first', async () => {
      await succeed()
      const since = new Date()
      await fail()
      wait(4_999)
      await fail()
      expect(sut.health.status).toEqual('up')
      wait(1)
      await fail(Object.assign(new Error('no'), { code: 'ECONNREFUSED' }))
      expect(sut.health).toEqual({
        status: 'down',
        since,
        answeredAt: since,
        reason: REASON,
        code: 'ECONNREFUSED'
      })
    })

    it('should stay down until one is answered', async () => {
      await fail()
      wait(5_000)
      await fail()
      wait(600_000)
      expect(sut.health.status).toEqual('down')
      await succeed()
      expect(sut.health.status).toEqual('up')
      expect(sut.isFailing).toEqual(false)
    })

    it('should count again from the first after an answer', async () => {
      await fail()
      wait(4_000)
      await succeed()
      await fail()
      wait(4_000)
      await fail()
      expect(sut.health.status).toEqual('up')
    })
  })

  describe('when the last answer is known from elsewhere', () => {
    it('should be up again while a request waits', async () => {
      await fail()
      wait(5_000)
      await fail()
      begin()
      wait(1)
      answeredAt = new Date()
      expect(sut.health.status).not.toEqual('down')
    })

    it('should not be down for two failures with an answer in between', async () => {
      await fail()
      wait(1)
      answeredAt = new Date()
      wait(60_000)
      await fail()
      expect(sut.health.status).not.toEqual('down')
    })
  })

  describe('when a request may wait for something else', () => {
    beforeEach(() => create({ forgetAfterMs: 30_000 }))

    it('should not be down however long it waits', () => {
      begin()
      wait(600_000)
      expect(sut.health).toEqual({ status: 'unknown' })
      expect(sut.waitingMs).toEqual(600_000)
    })

    it('should not be down any more once nothing has failed for a while', async () => {
      await fail()
      wait(5_000)
      await fail()
      begin()
      wait(29_999)
      expect(sut.health.status).toEqual('down')
      wait(1)
      expect(sut.health.status).toEqual('unknown')
    })
  })

  describe('when a request gets no answer in time', () => {
    let since: Date
    let request: ReturnType<typeof begin>

    beforeEach(async () => {
      create({ answerWithinMs: 10_000 })
      await succeed()
      wait(1_000)
      since = new Date()
      request = begin()
    })

    it('should be down at once', () => {
      wait(9_999)
      expect(sut.health.status).toEqual('up')
      wait(1)
      expect(sut.health).toEqual({
        status: 'down',
        since,
        answeredAt: new Date(+since - 1_000),
        reason: `${REASON}: no answer`
      })
    })

    it('should not be up because it is given up on', async () => {
      wait(30_000)
      await request.fail()
      expect(sut.health).toMatchObject({ status: 'down', since })
      begin()
      expect(sut.health).toMatchObject({ status: 'down', since })
    })

    it('should be up once it is answered after all', async () => {
      wait(30_000)
      await request.succeed()
      expect(sut.health.status).toEqual('up')
    })

    it('should not be down while others are answered', async () => {
      wait(9_000)
      await succeed()
      wait(9_000)
      expect(sut.health.status).toEqual('up')
    })
  })

  describe('when it is reset', () => {
    it('should not know any more', async () => {
      await fail()
      wait(5_000)
      await fail()
      sut.reset()
      expect(sut.health).toEqual({ status: 'unknown' })
      expect(sut.isFailing).toEqual(false)
    })
  })

  describe('when an error holds what should not be shown', () => {
    const failWith = async (error: unknown) => {
      await fail(error)
      wait(5_000)
      await fail(error)
      return sut.health.code
    }

    it.each([
      ['a code', Object.assign(new Error('x'), { code: '28P01' }), '28P01'],
      ['a numeric code', { code: 320 }, '320'],
      [
        'a name',
        Object.assign(new Error('x'), { name: 'QueueDoesNotExist' }),
        'QueueDoesNotExist'
      ],
      [
        'a code that is a text',
        Object.assign(new Error('x'), { code: 'user "orders" at 10.0.0.1' }),
        undefined
      ],
      ['only a message', new Error('orders@rabbit.internal'), undefined],
      ['a code that is too long', { code: 'a'.repeat(65) }, undefined],
      ['nothing', undefined, undefined]
    ])('should show the code of %s', async (_, error, code) => {
      expect(await failWith(error)).toEqual(code)
    })

    it('should not throw for one that cannot be read', async () => {
      const { proxy, revoke } = Proxy.revocable({}, {})
      revoke()
      expect(await failWith(proxy)).toBeUndefined()
    })
  })
})
