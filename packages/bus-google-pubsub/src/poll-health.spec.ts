import { PollHealth } from './poll-health'

const unavailable = Object.assign(new Error('gone'), { code: 14 })
const notFound = Object.assign(new Error('no such subscription'), { code: 5 })

describe('PollHealth', () => {
  let answeredAt: Date | undefined
  let sut: PollHealth

  beforeEach(() => {
    answeredAt = undefined
    sut = new PollHealth(() => answeredAt)
    sut.start()
  })

  it('should be down until the first answer', () => {
    expect(sut.report().status).toEqual('down')
    sut.answered('a')
    expect(sut.report()).toEqual({ status: 'up', answeredAt: expect.any(Date) })
  })

  describe('when the connection is lost', () => {
    const since = new Date(0)

    beforeEach(() => {
      sut.answered('a')
      sut.failed('a', unavailable, since)
    })

    it('should say since when, and keep that as others fail', () => {
      sut.failed('b', unavailable, new Date())
      expect(sut.report()).toMatchObject({
        status: 'down',
        since,
        code: 'UNAVAILABLE'
      })
    })

    it('should be up once any subscription is answered', () => {
      sut.answered('b')
      expect(sut.report().status).toEqual('up')
    })

    it('should be up once another request is answered', () => {
      answeredAt = new Date(Date.now() + 1)
      expect(sut.report().status).toEqual('up')
    })
  })

  describe('when a subscription is refused', () => {
    beforeEach(() => {
      sut.answered('a')
      sut.failed('a', notFound, new Date())
    })

    it('should stay down until that one is answered', () => {
      sut.answered('b')
      expect(sut.report()).toMatchObject({ status: 'down', code: 'NOT_FOUND' })
      sut.answered('a')
      expect(sut.report().status).toEqual('up')
    })

    it('should not repeat what Pub/Sub said', () => {
      expect(JSON.stringify(sut.report())).not.toContain('no such')
    })
  })
})
