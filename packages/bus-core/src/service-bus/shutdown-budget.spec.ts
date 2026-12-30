import { ShutdownTimeoutPassed } from './error'
import { ShutdownBudget } from './shutdown-budget'

const TIMEOUT_MS = 20_000

const tooLate = new Error('too late')

const never = async () => new Promise<void>(() => undefined)

describe('ShutdownBudget', () => {
  let sut: ShutdownBudget
  let numTold: number

  const createSut = (timeoutMs: number | undefined = TIMEOUT_MS) => {
    numTold = 0
    sut = new ShutdownBudget(timeoutMs, () => numTold++)
  }

  /**
   * Sends, and returns how long it took to be refused, or undefined if it was sent
   */
  const timeToRefuse = async (send: () => Promise<void>) => {
    const startedAt = performance.now()
    let isDone = false
    let refusedAfter: number | undefined
    sut
      .limit(send, () => tooLate)
      .catch((error: unknown) => {
        expect(error).toBe(tooLate)
        refusedAfter = performance.now() - startedAt
      })
      .finally(() => (isDone = true))
    while (!isDone) {
      await jest.advanceTimersByTimeAsync(1)
    }
    return refusedAfter
  }

  beforeEach(() => {
    jest.useFakeTimers()
    createSut()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe('when nothing has used it', () => {
    it('should have all of it left', () => {
      expect(sut.leftMs).toEqual(TIMEOUT_MS)
    })
  })

  describe('when it is used twice, with time in between', () => {
    it('should add up both uses, without the time in between', () => {
      const endFirst = sut.use()
      jest.advanceTimersByTime(3_000)
      expect(sut.leftMs).toEqual(TIMEOUT_MS - 3_000)
      endFirst()
      jest.advanceTimersByTime(60_000)
      expect(sut.leftMs).toEqual(TIMEOUT_MS - 3_000)
      sut.use()
      jest.advanceTimersByTime(4_000)
      expect(sut.leftMs).toEqual(TIMEOUT_MS - 7_000)
    })
  })

  describe('when uses overlap', () => {
    it.each([
      ['the first ends first', [0, 1]],
      ['the last ends first', [1, 0]]
    ])('should count the time they share once when %s', (_name, order) => {
      const ends = [sut.use()]
      jest.advanceTimersByTime(1_000)
      ends.push(sut.use())
      jest.advanceTimersByTime(1_000)
      ends[order[0]]()
      expect(sut.leftMs).toEqual(TIMEOUT_MS - 2_000)
      jest.advanceTimersByTime(1_000)
      ends[order[1]]()
      expect(sut.leftMs).toEqual(TIMEOUT_MS - 3_000)
    })
  })

  describe('when it is nearly used up', () => {
    it.each([
      [10_000, 2_000],
      [25_000, 5_000],
      [600_000, 5_000]
    ])(
      'should tell the handlers once, with a time of %p ms %p ms before the end',
      (timeoutMs, endingMs) => {
        createSut(timeoutMs)
        sut.use()
        expect(sut.check()).toEqual(timeoutMs - endingMs)
        jest.advanceTimersByTime(timeoutMs - endingMs - 1)
        expect(sut.check()).toEqual(1)
        expect(numTold).toEqual(0)
        expect(sut.isEnding).toEqual(false)
        jest.advanceTimersByTime(1)
        expect(sut.check()).toEqual(endingMs)
        sut.check()
        expect(numTold).toEqual(1)
        expect(sut.isEnding).toEqual(true)
      }
    )
  })

  describe('when there is no limit', () => {
    beforeEach(() => {
      sut = new ShutdownBudget(undefined, () => numTold++)
      sut.use()
      jest.advanceTimersByTime(3_600_000)
    })

    it('should never be used up', () => {
      expect(sut.leftMs).toEqual(Infinity)
      expect(sut.check()).toEqual(Infinity)
      expect(numTold).toEqual(0)
    })

    it('should not limit sends', async () => {
      let isSettled = false
      sut
        .limit(never, () => tooLate)
        .catch(() => undefined)
        .finally(() => (isSettled = true))
      await jest.advanceTimersByTimeAsync(3_600_000)
      expect(isSettled).toEqual(false)
    })

    it('should let work that ends late be kept, as before there was a limit', () => {
      sut.giveUp()
      expect(() => sut.assertNotGivenUp()).not.toThrow()
    })
  })

  describe('when dispose() has given up', () => {
    it('should refuse to keep more work', () => {
      expect(() => sut.assertNotGivenUp()).not.toThrow()
      sut.giveUp()
      expect(() => sut.assertNotGivenUp()).toThrow(ShutdownTimeoutPassed)
    })
  })

  describe('when a message is sent', () => {
    it('should not limit it before the bus was told to stop', async () => {
      void sut.limit(never, () => tooLate)
      await jest.advanceTimersByTimeAsync(10 * TIMEOUT_MS)
      expect(sut.leftMs).toEqual(TIMEOUT_MS)
    })

    it('should give it what is left, and then have the rest share a second', async () => {
      sut.begin()
      expect(await timeToRefuse(never)).toEqual(TIMEOUT_MS)
      expect(await timeToRefuse(never)).toEqual(1_000)
      expect(await timeToRefuse(never)).toBeLessThanOrEqual(1)
    })

    it('should count the time of those that fail together once', async () => {
      sut.begin()
      const refused = async () =>
        new Promise<void>((_, reject) => setTimeout(reject, 3_000, tooLate))
      await Promise.all([timeToRefuse(refused), timeToRefuse(refused)])
      expect(sut.leftMs).toBeCloseTo(TIMEOUT_MS - 3_000, -1)
    })

    it('should give the time back as it goes by, even if others are sent in vain meanwhile', async () => {
      sut.begin()
      await timeToRefuse(never)
      await timeToRefuse(never)
      for (let retries = 0; retries < 5; retries++) {
        await jest.advanceTimersByTimeAsync(1_000)
        const refused = Promise.reject(tooLate)
        await timeToRefuse(async () => refused)
      }
      expect(sut.leftMs).toBeGreaterThan(3_000)
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS)
      expect(sut.leftMs).toEqual(TIMEOUT_MS)
    })

    it('should not give it back while stop() or dispose() is waited for', async () => {
      sut.begin()
      await timeToRefuse(never)
      sut.use()
      jest.advanceTimersByTime(5_000)
      expect(sut.leftMs).toBeLessThanOrEqual(-5_000)
    })

    it('should not use up the time if it is sent', async () => {
      sut.begin()
      const send = async () =>
        new Promise<void>(resolve => setTimeout(resolve, TIMEOUT_MS / 2))
      expect(await timeToRefuse(send)).toEqual(undefined)
      expect(sut.leftMs).toEqual(TIMEOUT_MS)
    })

    it('should reject with the error of the transport', async () => {
      sut.begin()
      const refused = new Error('refused')
      await expect(
        sut.limit(
          async () => Promise.reject(refused),
          () => tooLate
        )
      ).rejects.toBe(refused)
    })
  })
})
