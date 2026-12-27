import { Message } from '@node-ts/bus-messages'
import { IMock, It, Mock, Times } from 'typemoq'
import { HandlerNotRegistered } from '../handler'
import { Logger } from '../logger'
import { BusMiddleware, IncomingContext } from '../middleware'
import { discardUnhandledMessages } from './discard-unhandled-messages'

const receive = (sut: BusMiddleware, messageName: unknown) =>
  sut.incoming!(
    { message: { $name: messageName } as Message } as IncomingContext,
    async () => {
      throw new HandlerNotRegistered(messageName as string)
    }
  )

describe('discardUnhandledMessages', () => {
  let logger: IMock<Logger>

  const verifyWarnings = (times: Times) =>
    logger.verify(l => l.warn(It.isAny(), It.isAny()), times)

  beforeEach(() => {
    logger = Mock.ofType<Logger>()
  })

  describe('when more than 1,000 message names are discarded', () => {
    beforeEach(async () => {
      const sut = discardUnhandledMessages(true, logger.object)
      for (let i = 0; i < 1_002; i++) {
        await receive(sut, `message-${i}`)
      }
    })

    it('should warn about the first 1,000 only', () => {
      verifyWarnings(Times.exactly(1_000))
    })

    it('should log the rest at debug', () => {
      logger.verify(l => l.debug(It.isAny(), It.isAny()), Times.exactly(2))
    })
  })

  describe('when a message name is not a string', () => {
    beforeEach(async () => {
      const sut = discardUnhandledMessages(true, logger.object)
      await receive(sut, { id: 1 })
      await receive(sut, { id: 1 })
    })

    it('should warn once', () => {
      verifyWarnings(Times.once())
    })
  })

  describe('when the discard function returns a thenable that rejects', () => {
    const rejection = new Error('lookup failed')
    let thrown: unknown

    beforeEach(async () => {
      const thenable = {
        then: (_resolve: unknown, reject: (error: Error) => void): void =>
          reject(rejection)
      }
      const sut = discardUnhandledMessages(
        (() => thenable) as unknown as () => boolean,
        logger.object
      )
      thrown = await receive(sut, 'message').then(
        () => undefined,
        error => error
      )
      await new Promise(resolve => setImmediate(resolve))
    })

    it('should keep the message', () => {
      expect(thrown).toBeInstanceOf(HandlerNotRegistered)
    })

    it('should log that the function returned a promise', () => {
      logger.verify(
        l =>
          l.error(
            It.is<string>(message => message.includes('returns a promise')),
            It.isAny()
          ),
        Times.once()
      )
    })

    it('should log the rejection', () => {
      logger.verify(
        l =>
          l.error(
            It.is<string>(message => message.includes('rejected')),
            It.isAny()
          ),
        Times.once()
      )
    })
  })
})
