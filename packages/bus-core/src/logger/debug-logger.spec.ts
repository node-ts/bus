import { format } from 'node:util'
import { IMock, It, Mock, Times } from 'typemoq'
import { serializeError } from '../util'
import { DebugLogger } from './debug-logger'

type ConsoleOutput = Pick<Console, 'warn' | 'error'>

const LOGGER_NAME = '@node-ts/bus-core:debug-logger-spec'
const META = { meta: 'example' }

describe('DebugLogger', () => {
  let consoleOutput: IMock<ConsoleOutput>
  let sut: DebugLogger

  const originalPatterns = process.env.DEBUG
  const setPatterns = (patterns: string | undefined) => {
    if (patterns === undefined) {
      delete process.env.DEBUG
    } else {
      process.env.DEBUG = patterns
    }
  }

  /** Runs `write`, and returns what it wrote to stderr itself rather than through the console */
  const captureStderr = (write: () => void): string => {
    const originalWrite = process.stderr.write
    let written = ''
    process.stderr.write = (text: string | Uint8Array) => {
      written += text.toString()
      return true
    }
    try {
      write()
    } finally {
      process.stderr.write = originalWrite
    }
    return written
  }

  afterAll(() => setPatterns(originalPatterns))

  const logAllLevels = () => {
    sut.debug('debug message', META)
    sut.trace('trace message', META)
    sut.info('info message', META)
    sut.warn('warn message', META)
    sut.error('error message', META)
    sut.fatal('fatal message')
  }

  describe('when DEBUG is not enabled for the namespace', () => {
    beforeAll(() => {
      setPatterns(undefined)
      consoleOutput = Mock.ofType<ConsoleOutput>()
      sut = new DebugLogger(LOGGER_NAME, consoleOutput.object)
      logAllLevels()
    })

    it('should write warnings to console.warn', () => {
      consoleOutput.verify(
        c => c.warn(`${LOGGER_NAME} warn message`, META),
        Times.once()
      )
    })

    it('should write errors to console.error', () => {
      consoleOutput.verify(
        c => c.error(`${LOGGER_NAME} error message`, META),
        Times.once()
      )
    })

    it('should write fatal errors to console.error', () => {
      consoleOutput.verify(
        c => c.error(`${LOGGER_NAME} fatal message`),
        Times.once()
      )
    })

    it('should not write debug, trace or info to the console', () => {
      consoleOutput.verify(c => c.warn(It.isAny(), It.isAny()), Times.once())
      consoleOutput.verify(
        c => c.error(It.isAny(), It.isAny()),
        Times.exactly(2)
      )
    })
  })

  describe('when DEBUG is enabled for the namespace', () => {
    let written: string

    beforeAll(() => {
      setPatterns(LOGGER_NAME)
      consoleOutput = Mock.ofType<ConsoleOutput>()
      sut = new DebugLogger(LOGGER_NAME, consoleOutput.object)
      written = captureStderr(logAllLevels)
    })

    it('should write every level to stderr with the time and namespace', () => {
      const lines = written.trimEnd().split('\n')
      const times = lines.map(line => line.slice(0, line.indexOf(' ')))
      expect(times.map(time => new Date(time).toISOString())).toEqual(times)
      expect(lines.map(line => line.slice(line.indexOf(' ') + 1))).toEqual([
        `${LOGGER_NAME} debug message { meta: 'example' }`,
        `${LOGGER_NAME} trace message { meta: 'example' }`,
        `${LOGGER_NAME} info message { meta: 'example' }`,
        `${LOGGER_NAME} warn message { meta: 'example' }`,
        `${LOGGER_NAME} error message { meta: 'example' }`,
        `${LOGGER_NAME} fatal message`
      ])
    })

    it('should not also write to the console', () => {
      consoleOutput.verify(c => c.warn(It.isAny(), It.isAny()), Times.never())
      consoleOutput.verify(c => c.error(It.isAny(), It.isAny()), Times.never())
    })
  })

  describe('when a log has errors that Node.js would print as [Object]', () => {
    class OrderRefused extends Error {
      readonly order = { product: 'secret product' }
      readonly customer = 'secret customer'

      constructor(message: string) {
        super(message)
        // After the stack was made, which says "Error"
        this.name = 'OrderRefused'
      }
    }

    const reworded = new TypeError('before')
    reworded.message = 'after'
    const meta = {
      messageName: 'place-order',
      error: serializeError(
        Object.assign(new Error('Message handling failed'), {
          rejections: [new OrderRefused('out of stock'), reworded],
          details: { items: [{ name: 'secret name', message: 'secret text' }] }
        })
      )
    }
    const original = structuredClone(meta)
    let printed: string[]

    beforeAll(() => {
      setPatterns(undefined)
      consoleOutput = Mock.ofType<ConsoleOutput>()
      const toConsole: string[] = []
      consoleOutput
        .setup(c => c.error(It.isAny(), It.isAny()))
        .callback((...log: unknown[]) => toConsole.push(format(...log)))
      new DebugLogger(LOGGER_NAME, consoleOutput.object).error('failed', meta)
      setPatterns(LOGGER_NAME)
      const toStderr = captureStderr(() =>
        new DebugLogger(LOGGER_NAME).error('failed', meta)
      )
      printed = [...toConsole, toStderr]
    })

    it('should print their name, message and stack', () => {
      expect(printed).toHaveLength(2)
      for (const log of printed) {
        expect(log).toMatch(
          /^ +OrderRefused: out of stock\n +at .*debug-logger\.spec\.ts/m
        )
        expect(log).toMatch(
          /^ +TypeError: after\n +at .*debug-logger\.spec\.ts/m
        )
        expect(log).toContain("messageName: 'place-order'")
      }
    })

    it('should not print anything else that is as deep', () => {
      printed.forEach(log => expect(log).not.toContain('secret'))
    })

    it('should not change the log', () => {
      expect(meta).toEqual(original)
    })
  })

  // What the `debug` package does with each
  describe.each([
    ['*', true],
    ['@node-ts/*', true],
    ['@node-ts/bus-core:*', true],
    ['*:debug-logger-spec', true],
    ['*bus*spec', true],
    ['other, @node-ts/*', true],
    ['other @node-ts/*', true],
    ['*,-@node-ts/bus-sqs:*', true],
    ['', false],
    ['other', false],
    ['@node-ts/bus-core', false],
    ['@NODE-TS/*', false],
    ['@node-ts.bus-core:*', false],
    ['@node-ts/bus-(core|sqs):*', false],
    ['-other', false],
    ['*,-@node-ts/bus-core:*', false],
    ['-@node-ts/bus-core:*,*', false]
  ])('when DEBUG is %j', (patterns, isEnabled) => {
    it(`should ${isEnabled ? '' : 'not '}write logs`, () => {
      setPatterns(patterns)
      const written = captureStderr(() => new DebugLogger(LOGGER_NAME).info(''))
      expect(written !== '').toEqual(isEnabled)
    })
  })

  describe.each([
    [undefined, '*', true],
    ['*', undefined, false],
    ['*', 'other', false],
    ['other', '*', true]
  ])(
    'when DEBUG changes from %j to %j after the first log',
    (before, after, isEnabled) => {
      it(`should ${isEnabled ? 'start' : 'stop'} writing logs`, () => {
        setPatterns(before)
        sut = new DebugLogger(LOGGER_NAME)
        const first = captureStderr(() => sut.info(''))
        setPatterns(after)
        const second = captureStderr(() => sut.info(''))
        expect([first !== '', second !== '']).toEqual([!isEnabled, isEnabled])
      })
    }
  )
})
