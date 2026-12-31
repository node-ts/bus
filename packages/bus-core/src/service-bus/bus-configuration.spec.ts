import {
  CompilerOptions,
  ModuleKind,
  ScriptTarget,
  transpileModule
} from 'typescript'
import { Handler, handlerFor, HandlerNotRecognized } from '../handler'
import { Receiver } from '../receiver'
import { TestCommand, testCommandHandler, TestDefinedCommand } from '../test'
import { TestEventClassHandler } from '../test/test-event-class-handler'
import { InMemoryQueue, Transport, TransportMethodsMissing } from '../transport'
import { ClassConstructor } from '../util'
import {
  WideEventReporter,
  WideEventsOptions,
  WideEventsOptionsInvalid
} from '../wide-events'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import {
  AbandonedMessageLimitInvalid,
  ConcurrencyInvalid,
  LeaseRenewalNotSupported,
  MaxLeaseRenewalInvalid,
  ShutdownTimeoutInvalid,
  UnhandledMessagesOptionsInvalid
} from './error'
import { UnhandledMessagesOptions } from './unhandled-messages-options'

let numConstructed = 0

/**
 * A class handler that compiles, but whose `handle` only exists on its instances
 */
class ArrowPropertyHandler {
  messageType = TestCommand
  handle = async (_: TestCommand): Promise<void> => undefined

  constructor() {
    numConstructed++
  }
}

class InheritedArrowPropertyHandler extends ArrowPropertyHandler {}

abstract class BaseHandler {
  async handle(_: TestCommand): Promise<void> {
    // Inherited by the handler under test
  }
}

class InheritedMethodHandler extends BaseHandler {
  get messageType() {
    return TestCommand
  }
}

class StaticMethodHandler {
  messageType = TestCommand

  static handle(): void {
    // Not on the prototype, so the bus can't call it on an instance
  }
}

/**
 * Compiles a decorated class handler whose `handle` is an arrow function property, as an app's build would
 */
const compileArrowPropertyHandler = (
  compilerOptions: CompilerOptions
): ClassConstructor<Handler> => {
  const { outputText } = transpileModule(
    `const decorate = (type: any, _?: any): any => type
    @decorate
    class CompiledHandler {
      handle = async () => undefined
    }
    exports.CompiledHandler = CompiledHandler`,
    { compilerOptions: { module: ModuleKind.CommonJS, ...compilerOptions } }
  )
  const exported: Record<string, ClassConstructor<Handler>> = {}
  new Function('exports', outputText)(exported)
  return exported.CompiledHandler
}

/**
 * Captures what a configuration call throws
 */
const errorOf = (configure: () => unknown): unknown => {
  try {
    configure()
  } catch (error) {
    return error
  }
  return undefined
}

describe('BusConfiguration', () => {
  let sut: BusConfiguration

  beforeEach(() => {
    sut = Bus.configure()
  })

  describe('when withHandler() is given a class whose handle is an arrow function property', () => {
    let error: HandlerNotRecognized

    beforeEach(() => {
      numConstructed = 0
      error = errorOf(() =>
        sut.withHandler(ArrowPropertyHandler)
      ) as HandlerNotRecognized
    })

    it('should throw HandlerNotRecognized naming the class', () => {
      expect(error).toBeInstanceOf(HandlerNotRecognized)
      expect(error.message).toEqual(
        'ArrowPropertyHandler is a class with no handle() method, so the bus would never call it'
      )
    })

    it('should say how to fix it', () => {
      expect(error.help).toContain('as a method of ArrowPropertyHandler')
    })

    it('should not construct the class', () => {
      expect(numConstructed).toEqual(0)
    })
  })

  describe('when withHandler() is given a class that inherits an arrow function property', () => {
    it('should throw HandlerNotRecognized naming the class', () => {
      expect(
        errorOf(() => sut.withHandler(InheritedArrowPropertyHandler))
      ).toMatchObject({
        constructor: HandlerNotRecognized,
        message: expect.stringContaining('InheritedArrowPropertyHandler')
      })
    })
  })

  describe('when handlerFor() is given a class whose handle is an arrow function property', () => {
    it('should throw HandlerNotRecognized naming the class and the message', () => {
      const error = errorOf(() =>
        sut.withHandler(handlerFor(TestCommand, ArrowPropertyHandler))
      ) as HandlerNotRecognized
      expect(error).toBeInstanceOf(HandlerNotRecognized)
      expect(error.message).toContain(
        `ArrowPropertyHandler for ${TestCommand.NAME}`
      )
    })
  })

  describe('when handlerFor() is given a compiled class whose handle is an arrow function property', () => {
    it.each<[string, CompilerOptions]>([
      [
        'with legacy decorators',
        { target: ScriptTarget.ES2022, experimentalDecorators: true }
      ],
      ['with standard decorators', { target: ScriptTarget.ES2022 }],
      [
        'to ES2015',
        { target: ScriptTarget.ES2015, experimentalDecorators: true }
      ]
    ])(
      'should throw HandlerNotRecognized for one compiled %s',
      (_, compilerOptions) => {
        const compiled = compileArrowPropertyHandler(compilerOptions)
        expect(
          errorOf(() => sut.withHandler(handlerFor(TestCommand, compiled)))
        ).toBeInstanceOf(HandlerNotRecognized)
      }
    )
  })

  describe('when withHandler() is given something else it cannot call', () => {
    const cases: [string, unknown, string, string][] = [
      ['undefined', undefined, 'The handler is undefined', 'circular import'],
      [
        'an instance of a handler class',
        new InheritedMethodHandler(),
        'an instance of InheritedMethodHandler',
        'Pass the class InheritedMethodHandler'
      ],
      [
        'an array of handlers that was not spread',
        [handlerFor(TestCommand, testCommandHandler)],
        'The handler is an array',
        'withHandler(...handlers)'
      ],
      [
        'a class whose handle method is static',
        StaticMethodHandler,
        'StaticMethodHandler is a class with no handle() method',
        'Remove `static` from StaticMethodHandler.handle'
      ],
      [
        'a function without its message type',
        function placeOrder() {
          return undefined
        },
        'placeOrder is a function',
        'handlerFor(Message, placeOrder)'
      ],
      [
        'an object that handlerFor() did not return',
        { message: TestCommand },
        'neither a function nor a handler class',
        'handlerFor(Message, handler)'
      ],
      [
        'a definition whose handler is undefined',
        { messageType: TestCommand, messageHandler: undefined },
        `The handler for ${TestCommand.NAME} is undefined`,
        'circular import'
      ]
    ]

    it.each(cases)(
      'should throw HandlerNotRecognized for %s',
      (_, handler, message, help) => {
        const error = errorOf(() =>
          sut.withHandler(handler as typeof InheritedMethodHandler)
        ) as HandlerNotRecognized
        expect(error).toBeInstanceOf(HandlerNotRecognized)
        expect(error.message).toContain(message)
        expect(error.help).toContain(help)
      }
    )
  })

  describe('when withHandler() is given a handler it can call', () => {
    it.each<[string, (config: BusConfiguration) => void]>([
      ['a class', config => config.withHandler(TestEventClassHandler)],
      [
        'a class that inherits its handle method',
        config => config.withHandler(InheritedMethodHandler)
      ],
      [
        'a class declared with handlerFor()',
        config =>
          config.withHandler(handlerFor(TestCommand, InheritedMethodHandler))
      ],
      [
        'an arrow function',
        config =>
          config.withHandler(handlerFor(TestCommand, testCommandHandler))
      ],
      [
        'a function declaration',
        config =>
          config.withHandler(
            handlerFor(TestCommand, function handleTestCommand() {
              return undefined
            })
          )
      ],
      [
        'a frozen function',
        config =>
          config.withHandler(
            handlerFor(
              TestCommand,
              Object.freeze(function handleTestCommand() {
                return undefined
              })
            )
          )
      ],
      [
        'a handler of a message declared with defineCommand()',
        config =>
          config
            .withMessageTypes() // it has a Date
            .withHandler(handlerFor(TestDefinedCommand, () => undefined))
      ]
    ])('should accept %s', (_, configure) => {
      expect(() => configure(sut)).not.toThrow()
    })
  })

  describe('when withCustomHandler() is given a class whose handle is an arrow function property', () => {
    it('should throw HandlerNotRecognized naming the class', () => {
      const error = errorOf(() =>
        sut.withCustomHandler(ArrowPropertyHandler, { resolveWith: () => true })
      ) as HandlerNotRecognized
      expect(error).toBeInstanceOf(HandlerNotRecognized)
      expect(error.message).toContain('ArrowPropertyHandler')
    })
  })

  describe('when withCustomHandler() is given a handler it can call', () => {
    it.each([
      ['a function', () => undefined],
      ['a class', InheritedMethodHandler]
    ])('should accept %s', (_, handler) => {
      expect(() =>
        sut.withCustomHandler(handler, { resolveWith: () => true })
      ).not.toThrow()
    })
  })

  describe('when withConcurrency() is given anything but a positive integer', () => {
    it.each<[unknown, string]>([
      [NaN, 'NaN'],
      [0, '0'],
      [-1, '-1'],
      [1.5, '1.5'],
      [Infinity, 'Infinity'],
      ['4', "'4'"],
      [undefined, 'undefined']
    ])(
      'should throw ConcurrencyInvalid naming the value for %p',
      (concurrency, shown) => {
        const error = errorOf(() =>
          sut.withConcurrency(concurrency as number)
        ) as ConcurrencyInvalid
        expect(error).toBeInstanceOf(ConcurrencyInvalid)
        expect(error.message).toEqual(
          `withConcurrency() takes a positive integer, but was given ${shown}`
        )
        expect(error.help).toContain('process.env.BUS_CONCURRENCY ?? 1')
      }
    )
  })

  describe('when withMaxLeaseRenewal() is given anything but a number of 0 or more', () => {
    it.each<[unknown, string]>([
      [NaN, 'NaN'],
      [-1, '-1'],
      [Infinity, 'Infinity'],
      ['4', "'4'"],
      [undefined, 'undefined']
    ])(
      'should throw MaxLeaseRenewalInvalid naming the value for %p',
      (maxRenewalMs, shown) => {
        const error = errorOf(() =>
          sut.withMaxLeaseRenewal(maxRenewalMs as number)
        ) as MaxLeaseRenewalInvalid
        expect(error).toBeInstanceOf(MaxLeaseRenewalInvalid)
        expect(error.message).toContain(`but was given ${shown}`)
      }
    )
  })

  describe('when withShutdownTimeout() is given anything but what a timer can wait for', () => {
    it.each<[unknown, string]>([
      [NaN, 'NaN'],
      [0, '0'],
      [-1, '-1'],
      [Infinity, 'Infinity'],
      // Node.js runs a timer this long straight away
      [2 ** 31, '2147483648'],
      ['4', "'4'"],
      [undefined, 'undefined']
    ])(
      'should throw ShutdownTimeoutInvalid naming the value for %p',
      (timeoutMs, shown) => {
        const error = errorOf(() =>
          sut.withShutdownTimeout(timeoutMs as number)
        ) as ShutdownTimeoutInvalid
        expect(error).toBeInstanceOf(ShutdownTimeoutInvalid)
        expect(error.message).toContain(`but was given ${shown}`)
      }
    )

    it('should accept the longest one', () => {
      expect(() => sut.withShutdownTimeout(2 ** 31 - 1)).not.toThrow()
    })
  })

  describe('when withMaxLeaseRenewal() is called', () => {
    const receiver: Receiver = { receive: async () => [] }

    it('should refuse a transport that does not renew messages', () => {
      const error = errorOf(() =>
        sut
          .withTransport(new InMemoryQueue())
          .withMaxLeaseRenewal(60_000)
          .build()
      ) as LeaseRenewalNotSupported
      expect(error).toBeInstanceOf(LeaseRenewalNotSupported)
      expect(error.message).toContain('InMemoryQueue')
      expect(error.help).toContain('maxAutoLockRenewalDurationInMs')
    })

    it('should refuse a receiver', () => {
      const queue = Object.assign(new InMemoryQueue(), {
        leaseMs: 30_000,
        renewLease: async () => true
      })
      const error = errorOf(() =>
        sut
          .withTransport(queue)
          .withReceiver(receiver)
          .withMaxLeaseRenewal(60_000)
          .build()
      ) as LeaseRenewalNotSupported
      expect(error).toBeInstanceOf(LeaseRenewalNotSupported)
      expect(error.message).toContain('Receiver')
    })

    it('should accept 0 with either', () => {
      expect(() =>
        sut
          .withTransport(new InMemoryQueue())
          .withReceiver(receiver)
          .withMaxLeaseRenewal(0)
          .build()
      ).not.toThrow()
    })

    it('should accept a bus that only sends, which renews nothing', () => {
      expect(() =>
        sut.asSendOnly().withMaxLeaseRenewal(60_000).build()
      ).not.toThrow()
    })
  })

  describe('when the transport lacks methods that every transport must have', () => {
    /**
     * A transport as an older version of bus-core allowed it
     */
    class OlderTransport extends InMemoryQueue {}

    const olderTransport = (...missing: (keyof Transport)[]): Transport => {
      const transport = new OlderTransport()
      missing.forEach(name =>
        Object.defineProperty(transport, name, { value: undefined })
      )
      return transport
    }

    const buildError = (
      transport: Transport,
      configure: (bus: BusConfiguration) => BusConfiguration = bus => bus
    ): TransportMethodsMissing =>
      errorOf(() =>
        configure(Bus.configure().withTransport(transport)).build()
      ) as TransportMethodsMissing

    it('should throw TransportMethodsMissing from build(), naming the transport, the methods and the fix', () => {
      const error = buildError(
        olderTransport('sendToAddress', 'assertSendable')
      )
      expect(error).toBeInstanceOf(TransportMethodsMissing)
      expect(error.message).toEqual(
        "OlderTransport can't be used as a transport, because it has no sendToAddress() and assertSendable()"
      )
      expect(error.help).toContain(
        'implement sendToAddress() and assertSendable()'
      )
    })

    it.each(['sendToAddress', 'assertSendable'] as const)(
      'should only name %s() when that is all it lacks',
      name => {
        expect(buildError(olderTransport(name))).toMatchObject({
          transportName: 'OlderTransport',
          methodNames: [name]
        })
      }
    )

    it('should throw for a bus that only sends too', () => {
      expect(
        buildError(olderTransport('sendToAddress'), bus => bus.asSendOnly())
      ).toBeInstanceOf(TransportMethodsMissing)
    })
  })

  describe('when withAbandonedMessageLimit() is given anything but a positive integer or Infinity', () => {
    it.each([0, -1, 1.5, NaN, '4', undefined])(
      'should throw AbandonedMessageLimitInvalid for %p',
      limit => {
        expect(() => sut.withAbandonedMessageLimit(limit as number)).toThrow(
          AbandonedMessageLimitInvalid
        )
      }
    )
  })

  describe('when withAbandonedMessageLimit() is given a positive integer or Infinity', () => {
    it.each([1, 10, Infinity])('should accept %p', limit => {
      expect(() => sut.withAbandonedMessageLimit(limit)).not.toThrow()
    })
  })

  describe('when withConcurrency() is given a positive integer', () => {
    it.each([1, 10])('should accept %p', concurrency => {
      expect(() => sut.withConcurrency(concurrency)).not.toThrow()
    })
  })

  describe('when withUnhandledMessages() is given anything but a boolean or a function', () => {
    it.each<[string, unknown, string]>([
      ['a string', { discard: 'true' }, "'true'"],
      ['a list', { discard: ['my-app/a'] }, "[ 'my-app/a' ]"],
      ['null', { discard: null }, 'null'],
      ['a misspelt key', { discrad: true }, 'undefined'],
      ['no options', undefined, 'undefined']
    ])(
      'should throw UnhandledMessagesOptionsInvalid for %s',
      (_, options, shown) => {
        const error = errorOf(() =>
          sut.withUnhandledMessages(options as UnhandledMessagesOptions)
        ) as UnhandledMessagesOptionsInvalid
        expect(error).toBeInstanceOf(UnhandledMessagesOptionsInvalid)
        expect(error.message).toEqual(
          `withUnhandledMessages() takes a discard of true, false or a function, but was given ${shown}`
        )
        expect(error.help).toContain('withUnhandledMessages({ discard:')
      }
    )
  })

  describe('when withWideEvents() is given something it cannot use', () => {
    it.each<[string, unknown, unknown, string]>([
      ['no function', undefined, {}, 'a function as its first argument'],
      [
        'a rate of NaN',
        () => undefined,
        { sampleSuccesses: NaN },
        'but was given NaN'
      ],
      [
        'a percentage',
        () => undefined,
        { sampleSuccesses: 5 },
        'from 0 to 1 as its sampleSuccesses'
      ],
      [
        'a rate that is text',
        () => undefined,
        { sampleSuccesses: '0.1' },
        "but was given '0.1'"
      ],
      [
        'a time below 0',
        () => undefined,
        { slowerThanMs: -1 },
        '0 or more as its slowerThanMs'
      ],
      [
        'a time of NaN',
        () => undefined,
        { slowerThanMs: NaN },
        'but was given NaN'
      ]
    ])(
      'should throw WideEventsOptionsInvalid for %s',
      (_, report, options, text) => {
        const error = errorOf(() =>
          sut.withWideEvents(
            report as WideEventReporter,
            options as WideEventsOptions
          )
        ) as WideEventsOptionsInvalid
        expect(error).toBeInstanceOf(WideEventsOptionsInvalid)
        expect(error.message).toContain(text)
        expect(error.help).toContain('withWideEvents(event =>')
      }
    )
  })

  describe('when withWideEvents() is given options it can use', () => {
    it.each([
      undefined,
      {},
      { sampleSuccesses: 0 },
      { sampleSuccesses: 1, slowerThanMs: 0 }
    ])('should accept %p', options => {
      expect(() => sut.withWideEvents(() => undefined, options)).not.toThrow()
    })
  })

  describe('when withUnhandledMessages() is given a boolean or a function', () => {
    it.each([true, false, () => true])('should accept %p', discard => {
      expect(() => sut.withUnhandledMessages({ discard })).not.toThrow()
    })

    it('should make the function allow for a message with no $name', () => {
      sut.withUnhandledMessages({
        // @ts-expect-error $name may be missing
        discard: ({ $name }) => $name.startsWith('my-app/')
      })
      sut.withUnhandledMessages({
        discard: ({ $name }) => !!$name?.startsWith('my-app/')
      })
    })
  })
})
