import { LinkState } from './link-state'

const MINUTE = 60_000

// The client can't be made to change its internals, or a frozen broker noticed within minutes
describe('LinkState', () => {
  let sut: LinkState
  let isOpen: boolean | undefined

  const create = (isHookKnown?: boolean) => {
    isOpen = true
    sut = new LinkState(() => isOpen, isHookKnown)
  }

  const refused = (code?: unknown) =>
    Object.assign(new Error('sb://orders.servicebus.windows.net refused'), {
      code
    })

  beforeEach(() => {
    jest.useFakeTimers()
    create()
  })

  afterEach(() => jest.useRealTimers())

  describe('when the link has not opened yet', () => {
    it('should be down', () => {
      expect(sut.health).toEqual({
        status: 'down',
        since: new Date(),
        reason: 'The link to the queue is not open yet'
      })
    })

    it('should be unknown after a minute, as the client may not say it opened', () => {
      jest.advanceTimersByTime(MINUTE)
      expect(sut.health).toEqual({ status: 'unknown' })
    })

    it('should stay down if the client has said so before', () => {
      create(true)
      jest.advanceTimersByTime(60 * MINUTE)
      expect(sut.health.status).toEqual('down')
    })
  })

  describe('when Service Bus opens the link and then closes it, as for a queue that does not exist', () => {
    it('should be down since the first failure', () => {
      const since = new Date()
      for (let attempt = 0; attempt < 3; attempt++) {
        sut.opening()
        sut.opened()
        expect(sut.health.answeredAt).toBeUndefined()
        sut.failed(refused('MessagingEntityNotFound'))
        jest.advanceTimersByTime(MINUTE / 2)
      }
      expect(sut.health).toEqual({
        status: 'down',
        since,
        reason: 'Could not receive from the queue',
        code: 'MessagingEntityNotFound'
      })
    })

    it('should be down if the client says that it opened after it failed', () => {
      sut.opening()
      sut.failed(refused('MessagingEntityNotFound'))
      sut.opened()
      jest.advanceTimersByTime(MINUTE / 2)
      expect(sut.health.status).toEqual('down')
      sut.opening()
      sut.opened()
      jest.advanceTimersByTime(1_000)
      expect(sut.health.status).toEqual('up')
    })
  })

  describe('when the link opens', () => {
    let answeredAt: Date

    beforeEach(() => {
      answeredAt = new Date()
      sut.opening()
      sut.opened()
      jest.advanceTimersByTime(1_000)
    })

    it('should be up', () => {
      jest.advanceTimersByTime(60 * MINUTE)
      expect(sut.health).toEqual({ status: 'up', answeredAt })
    })

    it('should be up if the client does not say whether its connection is open', () => {
      isOpen = undefined
      expect(sut.health.status).toEqual('up')
    })

    it('should be down since the connection closed, until it is open', () => {
      isOpen = false
      const since = new Date()
      expect(sut.health.since).toEqual(since)
      jest.advanceTimersByTime(MINUTE)
      expect(sut.health).toMatchObject({
        status: 'down',
        since,
        reason: 'Lost the connection to Service Bus'
      })
      isOpen = true
      expect(sut.health.status).toEqual('up')
      isOpen = false
      expect(sut.health.since).toEqual(new Date())
    })

    it('should be down from the first failure until it opens again', () => {
      const since = new Date()
      sut.failed(refused('GeneralError'))
      jest.advanceTimersByTime(60 * MINUTE)
      sut.failed(refused('ServiceTimeout'))
      expect(sut.health).toMatchObject({
        status: 'down',
        since,
        reason: 'Could not receive from the queue',
        code: 'ServiceTimeout'
      })
      sut.opening()
      sut.opened()
      expect(sut.health.status).toEqual('down')
      jest.advanceTimersByTime(1_000)
      expect(sut.health.status).toEqual('up')
    })
  })

  describe('when the client never says that the link opened', () => {
    beforeEach(() => sut.failed(refused('MessagingEntityNotFound')))

    it('should be down while it goes on failing', () => {
      jest.advanceTimersByTime(5 * MINUTE)
      sut.failed(refused('MessagingEntityNotFound'))
      jest.advanceTimersByTime(5 * MINUTE)
      expect(sut.health.status).toEqual('down')
    })

    it('should be unknown once it has not failed for a while', () => {
      jest.advanceTimersByTime(6 * MINUTE)
      expect(sut.health).toEqual({ status: 'unknown' })
    })

    it('should be up once a message arrives', () => {
      sut.received()
      expect(sut.health.status).toEqual('up')
    })
  })

  describe('when an error has no code that is text', () => {
    it.each([undefined, 7, { host: 'orders' }])('should leave out %p', code => {
      sut.failed(refused(code))
      expect(sut.health.code).toBeUndefined()
    })
  })
})
