import { TransportMessage } from '../transport'
import {
  AbandonedMessageGuard,
  Admission,
  IsolationTimings
} from './abandoned-message-guard'

const LIMIT = 5
const CONCURRENCY = 3
const TIMINGS: IsolationTimings = {
  waitMs: 1_000,
  minSetAsideMs: 5_000,
  maxSetAsideMs: 10_000,
  maxIsolationMs: 60_000
}

const createMessage = (abandonedDeliveries?: number) =>
  ({ abandonedDeliveries }) as TransportMessage<unknown>

describe('AbandonedMessageGuard', () => {
  let sut: AbandonedMessageGuard

  const createSut = ({
    limit = LIMIT,
    concurrency = CONCURRENCY,
    isolates = true
  } = {}) => new AbandonedMessageGuard(limit, concurrency, isolates, TIMINGS)

  /**
   * What's decided about a message, or `undefined` while that waits
   */
  const admit = (message: TransportMessage<unknown>) => {
    const admitted: { admission?: Admission } = {}
    void sut.admit(message).then(admission => {
      admitted.admission = admission
    })
    return admitted
  }

  const admitted = async (message: TransportMessage<unknown>) => {
    const result = admit(message)
    await jest.advanceTimersByTimeAsync(0)
    return result.admission
  }

  beforeEach(() => {
    jest.useFakeTimers()
    sut = createSut()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe('when a message has been abandoned fewer times than leave it one attempt', () => {
    it.each([undefined, 0, 1, LIMIT - 2])(
      'should have it handled straight away after %p',
      async abandonedDeliveries => {
        expect(await admitted(createMessage(abandonedDeliveries))).toEqual(
          'handle'
        )
      }
    )

    it('should have it handled beside a last attempt', async () => {
      admit(createMessage(LIMIT - 1))
      expect(await admitted(createMessage(LIMIT - 2))).toEqual('handle')
    })
  })

  describe('when a message has been abandoned as often as the limit', () => {
    it.each([LIMIT, LIMIT + 1])(
      'should have it dead-lettered after %p',
      async abandonedDeliveries => {
        expect(await admitted(createMessage(abandonedDeliveries))).toEqual(
          'deadLetter'
        )
      }
    )
  })

  describe('when a message is on its last attempt', () => {
    let first: TransportMessage<unknown>
    let firstAdmitted: { admission?: Admission }

    beforeEach(async () => {
      first = createMessage(LIMIT - 1)
      firstAdmitted = admit(first)
      await jest.advanceTimersByTimeAsync(TIMINGS.waitMs - 1)
    })

    it('should wait for those that arrived with it to be set aside', async () => {
      expect(firstAdmitted.admission).toBeUndefined()
      await jest.advanceTimersByTimeAsync(1)
      expect(firstAdmitted.admission).toEqual('handle')
    })

    it('should set another aside, before and after the wait', async () => {
      expect(await admitted(createMessage(LIMIT - 1))).toEqual('setAside')
      await jest.advanceTimersByTimeAsync(TIMINGS.waitMs)
      expect(await admitted(createMessage(LIMIT - 1))).toEqual('setAside')
    })

    describe('and it is released', () => {
      beforeEach(() => sut.release(first))

      it('should give another its last attempt', async () => {
        const next = admit(createMessage(LIMIT - 1))
        await jest.advanceTimersByTimeAsync(TIMINGS.waitMs)
        expect(next.admission).toEqual('handle')
      })
    })

    describe('and a message that was set aside is released', () => {
      beforeEach(async () => {
        const other = createMessage(LIMIT - 1)
        await admitted(other)
        sut.release(other)
      })

      it('should still set others aside', async () => {
        expect(await admitted(createMessage(LIMIT - 1))).toEqual('setAside')
      })
    })

    describe('and it is still being handled after the longest isolation', () => {
      let second: TransportMessage<unknown>
      let secondAdmitted: { admission?: Admission }

      beforeEach(async () => {
        await jest.advanceTimersByTimeAsync(TIMINGS.maxIsolationMs)
        second = createMessage(LIMIT - 1)
        secondAdmitted = admit(second)
        await jest.advanceTimersByTimeAsync(TIMINGS.waitMs)
      })

      it('should give another its last attempt', () => {
        expect(secondAdmitted.admission).toEqual('handle')
      })

      it('should not end the isolation of that one once the first is released', async () => {
        sut.release(first)
        expect(await admitted(createMessage(LIMIT - 1))).toEqual('setAside')
      })
    })

    describe('and it is released just before the longest isolation ends', () => {
      it('should isolate the next for as long', async () => {
        await jest.advanceTimersByTimeAsync(TIMINGS.maxIsolationMs - 2_000)
        sut.release(first)
        admit(createMessage(LIMIT - 1))
        await jest.advanceTimersByTimeAsync(TIMINGS.maxIsolationMs - 1)
        expect(await admitted(createMessage(LIMIT - 1))).toEqual('setAside')
      })
    })
  })

  describe('when one message is handled at a time', () => {
    beforeEach(() => (sut = createSut({ concurrency: 1 })))

    it('should have a last attempt handled without waiting', async () => {
      expect(await admitted(createMessage(LIMIT - 1))).toEqual('handle')
    })
  })

  describe('when messages cannot be set aside', () => {
    beforeEach(() => (sut = createSut({ isolates: false })))

    it('should have every last attempt handled straight away', async () => {
      expect(await admitted(createMessage(LIMIT - 1))).toEqual('handle')
      expect(await admitted(createMessage(LIMIT - 1))).toEqual('handle')
    })

    it('should still have a message dead-lettered at the limit', async () => {
      expect(await admitted(createMessage(LIMIT))).toEqual('deadLetter')
    })
  })

  describe('when the limit is 1', () => {
    beforeEach(() => (sut = createSut({ limit: 1 })))

    it('should have new messages handled together, as each is on its only attempt', async () => {
      expect(await admitted(createMessage(0))).toEqual('handle')
      expect(await admitted(createMessage(0))).toEqual('handle')
      expect(await admitted(createMessage(1))).toEqual('deadLetter')
    })
  })

  describe('when there is no limit', () => {
    beforeEach(() => (sut = createSut({ limit: Infinity })))

    it('should have every message handled', async () => {
      expect(await admitted(createMessage(1_000_000))).toEqual('handle')
    })
  })

  describe('when it chooses how long to set a message aside', () => {
    it.each([
      [0, TIMINGS.minSetAsideMs],
      [0.999999, TIMINGS.maxSetAsideMs]
    ])('should stay within the timings', (random, expected) => {
      const mathRandom = jest.spyOn(Math, 'random').mockReturnValue(random)
      expect(sut.setAsideDelay()).toEqual(expected)
      mathRandom.mockRestore()
    })
  })
})
