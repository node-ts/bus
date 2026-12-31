import { RequestBatcher } from './request-batcher'

describe('RequestBatcher', () => {
  let requests: { items: string[]; settle: (error?: Error) => void }[]
  let sut: RequestBatcher<string>

  const nextTick = async () => new Promise(resolve => setImmediate(resolve))

  beforeEach(() => {
    requests = []
    sut = new RequestBatcher<string>(
      async items =>
        new Promise((resolve, reject) => {
          requests.push({
            items,
            settle: error => (error ? reject(error) : resolve())
          })
        }),
      { items: 3, bytes: 10, requests: 2 },
      item => item.length
    )
  })

  it('should send items of the same moment and key together, up to the limits', async () => {
    void sut.add('a', '1')
    void sut.add('b', '2')
    void sut.add('a', '3')
    void sut.add('a', 'x'.repeat(20))
    await nextTick()
    expect(requests.map(({ items }) => items)).toEqual([
      ['1', '3'],
      ['x'.repeat(20)],
      ['2']
    ])
  })

  it('should have items wait for a request to end once there are enough of them', async () => {
    for (const item of ['1', '2']) {
      void sut.add('a', item)
      await nextTick()
    }
    void sut.add('a', '3')
    await nextTick()
    void sut.add('a', '4')
    await nextTick()
    expect(requests).toHaveLength(2)
    requests[0].settle()
    await nextTick()
    expect(requests[2].items).toEqual(['3', '4'])
  })

  it('should settle each item as its request was, and go on after a failure', async () => {
    const [first, second] = [sut.add('a', '1'), sut.add('b', '2')]
    await nextTick()
    requests[0].settle(new Error('refused'))
    requests[1].settle()
    await expect(first).rejects.toThrow('refused')
    await expect(second).resolves.toBeUndefined()
    const third = sut.add('a', '3')
    await nextTick()
    requests[2].settle()
    await expect(third).resolves.toBeUndefined()
  })
})
