import { RecordingLogger, TestCommand } from '../test'
import { TransportMessage } from '../transport'
import { MessageLeaseEnded, MessageLeaseEndReason } from './error'
import { MessageLease } from './message-lease'

const LEASE_MS = 3_000
const MAX_MS = 9_000

const message: TransportMessage<unknown> = {
  id: 'transport-1',
  domainMessage: new TestCommand(),
  attributes: {
    messageId: 'message-1',
    attributes: {},
    stickyAttributes: {}
  },
  raw: {},
  failedAttempts: 0
}

const never = async () => new Promise<boolean>(() => undefined)

describe('MessageLease', () => {
  let sut: MessageLease
  let logger: RecordingLogger
  let renewals: number[]
  let startedAt: number

  const createSut = ({
    leaseMs = LEASE_MS,
    maxRenewalMs = MAX_MS,
    renew = async (_attempt: number): Promise<boolean> => true
  } = {}) => {
    startedAt = performance.now()
    sut = new MessageLease(
      message,
      {
        leaseMs,
        renewLease: async () => {
          renewals.push(performance.now() - startedAt)
          return renew(renewals.length)
        }
      },
      maxRenewalMs,
      logger.factory('test')
    )
  }

  const reason = () => sut.signal.reason as MessageLeaseEnded

  beforeEach(() => {
    jest.useFakeTimers()
    logger = new RecordingLogger()
    renewals = []
  })

  afterEach(() => {
    sut.stop()
    jest.useRealTimers()
  })

  describe('when a message is handled for longer than its lease', () => {
    beforeEach(async () => {
      createSut()
      await jest.advanceTimersByTimeAsync(5_000)
    })

    it('should renew it every third of the lease', () => {
      expect(renewals).toEqual([1_000, 2_000, 3_000, 4_000, 5_000])
    })

    it('should not tell its handlers to stop', () => {
      expect(sut.signal.aborted).toEqual(false)
      expect(logger.logs).toEqual([])
    })
  })

  describe('when the message is about to be settled', () => {
    it('should renew it no more', async () => {
      createSut()
      await jest.advanceTimersByTimeAsync(1_000)
      sut.stop()
      await jest.advanceTimersByTimeAsync(20_000)
      expect(renewals).toEqual([1_000])
      expect(sut.signal.aborted).toEqual(false)
    })

    it('should not log a renewal that fails, or says that it is not held, after that', async () => {
      for (const answer of [
        async () => Promise.reject(new Error('late')),
        async () => false
      ]) {
        createSut({
          renew: async () => {
            await new Promise(resolve => setTimeout(resolve, 500))
            return answer()
          }
        })
        await jest.advanceTimersByTimeAsync(1_000)
        sut.stop()
        await jest.advanceTimersByTimeAsync(20_000)
        expect(logger.logs).toEqual([])
        expect(sut.signal.aborted).toEqual(false)
      }
    })
  })

  describe('when it has been renewed for the maximum', () => {
    beforeEach(() => createSut())

    it('should tell the handlers a third of the lease before that ends', async () => {
      // The last renewal, at 8 s, lasts until 11 s
      await jest.advanceTimersByTimeAsync(9_999)
      expect(renewals.at(-1)).toEqual(8_000)
      expect(sut.signal.aborted).toEqual(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(reason()).toBeInstanceOf(MessageLeaseEnded)
      expect(reason()).toMatchObject({
        why: MessageLeaseEndReason.MaximumReached,
        messageName: TestCommand.NAME,
        messageId: 'message-1'
      })
      expect(reason().help).toContain('withMaxLeaseRenewal()')
    })

    it('should only log it once the lease ends', async () => {
      await jest.advanceTimersByTimeAsync(10_999)
      expect(logger.logs).toEqual([])
      await jest.advanceTimersByTimeAsync(1)
      expect(logger.holding('maximum-reached')).toHaveLength(1)
    })
  })

  describe('when the lease is longer than the maximum', () => {
    it.each([0, 1_000])(
      'should renew nothing, and not cut the lease short, with a maximum of %p',
      async maxRenewalMs => {
        createSut({ leaseMs: 30_000, maxRenewalMs })
        await jest.advanceTimersByTimeAsync(19_999)
        expect(sut.signal.aborted).toEqual(false)
        await jest.advanceTimersByTimeAsync(1)
        expect(reason().why).toEqual(MessageLeaseEndReason.MaximumReached)
        expect(renewals).toEqual([])
      }
    )
  })

  describe('when a renewal is answered that the message is no longer held', () => {
    beforeEach(async () => {
      createSut({ renew: async attempt => attempt < 2 })
      await jest.advanceTimersByTimeAsync(20_000)
    })

    it('should tell the handlers', () => {
      expect(reason().why).toEqual(MessageLeaseEndReason.TakenOver)
      expect(logger.holding('taken-over')).toHaveLength(1)
    })

    it('should not ask again', () => {
      expect(renewals).toEqual([1_000, 2_000])
    })
  })

  describe('when renewals fail', () => {
    it('should log it once, and carry on once one works', async () => {
      createSut({
        renew: async attempt => {
          if (attempt < 3) {
            throw new Error('unreachable')
          }
          return true
        }
      })
      await jest.advanceTimersByTimeAsync(5_000)
      expect(logger.holding('Could not renew')).toHaveLength(1)
      expect(renewals).toHaveLength(5)
    })

    it('should count the lease as lost once it ends, and still try', async () => {
      createSut({ renew: async () => Promise.reject(new Error('unreachable')) })
      await jest.advanceTimersByTimeAsync(2_999)
      expect(sut.signal.aborted).toEqual(false)
      await jest.advanceTimersByTimeAsync(3_001)
      expect(reason().why).toEqual(MessageLeaseEndReason.NotRenewed)
      expect(renewals).toHaveLength(6)
      expect(logger.holding('not-renewed')).toHaveLength(1)
    })
  })

  describe('when renewals get no answer', () => {
    it('should try again, and count the lease as lost once it ends', async () => {
      createSut({ renew: never })
      await jest.advanceTimersByTimeAsync(3_000)
      expect(renewals).toEqual([1_000, 2_000, 3_000])
      expect(reason().why).toEqual(MessageLeaseEndReason.NotRenewed)
    })
  })

  describe('when a renewal works after the lease was taken for lost', () => {
    it('should renew it again, with the signal still aborted', async () => {
      createSut({ renew: async attempt => (attempt < 4 ? never() : true) })
      await jest.advanceTimersByTimeAsync(8_000)
      expect(renewals).toHaveLength(8)
      expect(sut.signal.aborted).toEqual(true)
      expect(logger.holding('ended while')).toHaveLength(1)
    })

    it('should tell if it is lost again', async () => {
      createSut({
        renew: async attempt => (attempt === 4 ? true : never()),
        maxRenewalMs: 60_000
      })
      await jest.advanceTimersByTimeAsync(20_000)
      expect(logger.holding('ended while')).toHaveLength(2)
    })
  })

  describe('when the event loop was blocked until after the lease', () => {
    it('should ask whether the message is still held before it tells the handlers', async () => {
      createSut()
      // The first timer runs when the loop is free, with the clock past the lease
      const now = performance.now.bind(performance)
      const clock = jest
        .spyOn(performance, 'now')
        .mockImplementation(() => now() + 5_000)
      await jest.advanceTimersByTimeAsync(1_000)
      clock.mockRestore()
      expect(renewals).toHaveLength(1)
      expect(sut.signal.aborted).toEqual(false)
    })
  })

  describe('when how long the lease is is not known', () => {
    it('should renew nothing, and never tell the handlers', async () => {
      sut = new MessageLease(
        message,
        { leaseMs: undefined, renewLease: async () => true },
        MAX_MS,
        logger.factory('test')
      )
      await jest.advanceTimersByTimeAsync(600_000)
      expect(sut.signal.aborted).toEqual(false)
    })
  })

  describe('when the lease is longer than a timer can be', () => {
    it('should not take it for ended', async () => {
      createSut({ leaseMs: 4 * 2 ** 31, maxRenewalMs: 0 })
      await jest.advanceTimersByTimeAsync(60_000)
      expect(sut.signal.aborted).toEqual(false)
    })
  })

  describe('when it is aborted twice', () => {
    it('should keep the first reason', () => {
      createSut()
      const first = new Error('first')
      sut.abort(first)
      sut.abort(new Error('second'))
      expect(sut.signal.reason).toBe(first)
    })
  })
})
