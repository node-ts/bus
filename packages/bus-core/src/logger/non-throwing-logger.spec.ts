import { IMock, It, Mock, Times } from 'typemoq'
import { Logger } from './logger'
import { createNonThrowingLoggerFactory } from './non-throwing-logger'

const LEVELS = ['debug', 'trace', 'info', 'warn', 'error', 'fatal'] as const

describe('createNonThrowingLoggerFactory', () => {
  describe.each(LEVELS)('when logging at %s', level => {
    let logger: IMock<Logger>
    let sut: Logger

    beforeEach(() => {
      logger = Mock.ofType<Logger>()
      sut = createNonThrowingLoggerFactory(() => logger.object)('target')
    })

    it('should pass the message and its context to the logger', () => {
      const meta = { id: 1 }
      sut[level]('Logged', meta)
      logger.verify(l => l[level]('Logged', meta), Times.once())
    })

    describe('and the logger throws on the context', () => {
      beforeEach(() => {
        logger
          .setup(l => l[level]('Logged', It.isObjectWith({ id: 1n })))
          .throws(new TypeError('Not JSON'))
        sut[level]('Logged', { id: 1n })
      })

      it('should log it again with a context JSON can write, and why', () => {
        logger.verify(
          l =>
            l[level](
              'Logged',
              It.is<object>(
                meta =>
                  'id' in meta &&
                  meta.id === '1' &&
                  'loggingError' in meta &&
                  (meta.loggingError as Error).message === 'Not JSON'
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

  describe('when several loggers always throw', () => {
    const consoleWarn = Mock.ofInstance(console.warn)
    const originalWarn = console.warn

    beforeAll(() => {
      console.warn = consoleWarn.object
      const logger = Mock.ofType<Logger>()
      logger
        .setup(l => l.info(It.isAny(), It.isAny()))
        .throws(new Error('Disk is full'))
      const sut = createNonThrowingLoggerFactory(() => logger.object)
      sut('first').info('Logged', {})
      sut('first').info('Logged', {})
      sut('second').info('Logged', {})
    })

    afterAll(() => {
      console.warn = originalWarn
    })

    it('should warn once on the console, with the error', () => {
      consoleWarn.verify(w => w(It.isAny(), It.isAny()), Times.once())
      consoleWarn.verify(
        w =>
          w(
            It.is<string>(message => message.includes('withLogger()')),
            'Error: Disk is full'
          ),
        Times.once()
      )
    })
  })
})
