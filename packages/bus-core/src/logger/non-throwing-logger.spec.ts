import { IMock, It, Mock, Times } from 'typemoq'
import { Logger } from './logger'
import { createNonThrowingLogger } from './non-throwing-logger'

const LEVELS = ['debug', 'trace', 'info', 'warn', 'error', 'fatal'] as const

describe('createNonThrowingLogger', () => {
  describe.each(LEVELS)('when logging at %s', level => {
    let logger: IMock<Logger>
    let sut: Logger

    beforeEach(() => {
      logger = Mock.ofType<Logger>()
      sut = createNonThrowingLogger(logger.object)
    })

    it('should pass the message and its context to the logger', () => {
      const meta = { id: 1 }
      sut[level]('Logged', meta)
      logger.verify(l => l[level]('Logged', meta), Times.once())
    })

    describe('and the logger throws on the context', () => {
      beforeEach(() => {
        logger
          .setup(l => l[level]('Logged', It.isObjectWith({ id: 1 })))
          .throws(new RangeError('Too deep'))
        sut[level]('Logged', { id: 1 })
      })

      it('should log the message with why its context is missing', () => {
        logger.verify(
          l =>
            l[level](
              'Logged',
              It.is<object>(
                meta =>
                  'loggingError' in meta &&
                  (meta.loggingError as Error).message === 'Too deep'
              )
            ),
          Times.once()
        )
      })
    })

    describe('and the logger always throws', () => {
      it('should not throw', () => {
        logger
          .setup(l => l[level](It.isAny(), It.isAny()))
          .throws(new Error('Logger failed'))
        expect(() => sut[level]('Logged', { id: 1 })).not.toThrow()
      })
    })
  })
})
