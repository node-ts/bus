import { MAX_RETRY_DELAY, toRetryDelay, toRetryQueueDelay } from './retry-delay'

describe('toRetryDelay', () => {
  it.each([
    [0, 0],
    [5, 5],
    [5.2, 6],
    [-10, 0],
    [NaN, 0],
    [Infinity, MAX_RETRY_DELAY],
    [MAX_RETRY_DELAY + 1, MAX_RETRY_DELAY]
  ])(
    'should turn a delay of %s into a TTL of %s',
    (delay: number, expected: number) => {
      expect(toRetryDelay(delay)).toEqual(expected)
    }
  )
})

describe('toRetryQueueDelay', () => {
  it.each([
    [0, 64],
    [1, 64],
    [64, 64],
    [65, 256],
    [1000, 1024],
    [1024, 1024],
    [1025, 4096],
    [2 ** 30, 2 ** 30],
    [2 ** 30 + 1, 2 ** 32],
    [MAX_RETRY_DELAY, 2 ** 32]
  ])(
    'should put a delay of %s in the %sms retry queue',
    (delay: number, expected: number) => {
      expect(toRetryQueueDelay(delay)).toEqual(expected)
    }
  )

  it('should never put a delay over 64 ms in a queue of four times that or more', () => {
    for (let delay = 65; delay < 100_000; delay += 37) {
      const queueDelay = toRetryQueueDelay(delay)
      expect(queueDelay).toBeGreaterThanOrEqual(delay)
      expect(queueDelay).toBeLessThan(delay * 4)
    }
  })
})
