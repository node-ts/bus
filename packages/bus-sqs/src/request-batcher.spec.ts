import { RequestBatcher, RequestBatcherOptions } from './request-batcher'

/**
 * An error as the AWS SDK throws it
 */
const awsError = (name: string, httpStatusCode?: number) =>
  Object.assign(new Error(name), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode }
  })

describe('RequestBatcher', () => {
  /**
   * What each request had in it. A batch is an array.
   */
  let requests: (number | number[])[]
  /**
   * Answers the batches that are waiting for one, the oldest first, with the indexes of the entries that failed or an error
   */
  let answers: ((answer?: number[] | Error) => void)[]

  const createSut = (options: Partial<RequestBatcherOptions<number>> = {}) => {
    requests = []
    answers = []
    return new RequestBatcher<number>({
      sendOne: async item => {
        requests.push(item)
      },
      sendBatch: async items => {
        requests.push(items)
        return new Promise((resolve, reject) => {
          answers.push((answer = []) =>
            answer instanceof Error ? reject(answer) : resolve(answer)
          )
        })
      },
      ...options
    })
  }

  const range = (length: number, first = 0) =>
    Array.from({ length }, (_, i) => first + i)

  /**
   * Adds items in the same turn of the event loop, and lets that end
   * @returns what became of each once they've all been answered
   */
  const add = async (
    sut: RequestBatcher<number>,
    items: number[],
    size?: number
  ) => {
    const outcomes = Promise.all(
      items.map(async item =>
        sut.add(item, size).then(
          () => 'sent',
          (error: Error) => error.name
        )
      )
    )
    await jest.advanceTimersByTimeAsync(0)
    return { outcomes }
  }

  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe('when one entry is added', () => {
    it('should send it by itself', async () => {
      const { outcomes } = await add(createSut(), [1])
      expect(requests).toEqual([1])
      await expect(outcomes).resolves.toEqual(['sent'])
    })
  })

  describe('when entries are added in the same turn', () => {
    it('should send up to 10 in a request, without waiting for an answer', async () => {
      await add(createSut(), range(25))
      expect(requests).toEqual([range(10), range(10, 10), range(5, 20)])
    })

    it('should not send more than fit in a request', async () => {
      await add(createSut({ maxBytes: 100 }), range(5), 40)
      expect(requests).toEqual([[0, 1], [2, 3], 4])
    })

    it('should send one that is too large by itself', async () => {
      await add(createSut({ maxBytes: 100 }), range(2), 101)
      expect(requests).toEqual([0, 1])
    })
  })

  describe('when the most requests are in flight', () => {
    let sut: RequestBatcher<number>

    beforeEach(async () => {
      sut = createSut({ maxInFlight: 1 })
      await add(sut, [0, 1])
      await add(sut, [2])
      await add(sut, [3])
    })

    it('should keep entries that are added', () => {
      expect(requests).toEqual([[0, 1]])
    })

    it('should send them together once one is answered', async () => {
      answers[0]()
      await jest.advanceTimersByTimeAsync(0)
      expect(requests).toEqual([
        [0, 1],
        [2, 3]
      ])
    })

    it('should send them once there are 10', async () => {
      await add(sut, range(9, 4))
      expect(requests).toEqual([[0, 1], range(10, 2)])
    })

    it('should send them after 100 ms if none is answered', async () => {
      await jest.advanceTimersByTimeAsync(99)
      expect(requests).toHaveLength(1)
      await jest.advanceTimersByTimeAsync(1)
      expect(requests).toEqual([
        [0, 1],
        [2, 3]
      ])
    })

    it('should count one that is answered late only once', async () => {
      await jest.advanceTimersByTimeAsync(100)
      answers[0]()
      await add(sut, [4])
      expect(requests).toHaveLength(2)
    })
  })

  describe('when entries of a batch fail', () => {
    it('should send only those again, each by itself', async () => {
      const { outcomes } = await add(createSut(), range(4))
      answers[0]([1, 3])
      await expect(outcomes).resolves.toEqual(Array(4).fill('sent'))
      expect(requests).toEqual([range(4), 1, 3])
    })

    it('should reject one that fails again with its own error', async () => {
      const { outcomes } = await add(
        createSut({
          sendOne: async item => {
            throw awsError(`Refused${item}`)
          }
        }),
        range(4)
      )
      answers[0]([1, 3])
      await expect(outcomes).resolves.toEqual([
        'sent',
        'Refused1',
        'sent',
        'Refused3'
      ])
    })
  })

  describe('when a batch fails as a whole', () => {
    it.each([
      ['NotFoundException', 404],
      ['BatchRequestTooLong', 400],
      ['AuthorizationErrorException', 403]
    ])('should send each entry by itself after %s', async (name, status) => {
      const { outcomes } = await add(createSut(), [0, 1])
      answers[0](awsError(name, status))
      await expect(outcomes).resolves.toEqual(['sent', 'sent'])
      expect(requests).toEqual([[0, 1], 0, 1])
    })

    it.each([
      ['ThrottledException', 429],
      ['RequestThrottled', 403],
      ['KMSThrottlingException', 400],
      ['InternalErrorException', 500],
      ['ServiceUnavailable', 503],
      ['TimeoutError', undefined],
      ['AbortError', undefined]
    ])('should reject each entry after %s', async (name, status) => {
      const { outcomes } = await add(createSut(), [0, 1])
      answers[0](awsError(name, status))
      await expect(outcomes).resolves.toEqual([name, name])
      expect(requests).toEqual([[0, 1]])
    })
  })
})
