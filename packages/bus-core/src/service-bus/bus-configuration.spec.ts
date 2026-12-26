import {
  CompilerOptions,
  ModuleKind,
  ScriptTarget,
  transpileModule
} from 'typescript'
import { Handler, handlerFor, HandlerNotRecognized } from '../handler'
import { TestCommand, testCommandHandler, TestDefinedCommand } from '../test'
import { TestEventClassHandler } from '../test/test-event-class-handler'
import { ClassConstructor } from '../util'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { ConcurrencyInvalid } from './error'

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
        'a class with no name',
        class extends BaseHandler {
          messageType = TestCommand
        },
        'has no name',
        'Give the class a name'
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
          config.withHandler(handlerFor(TestDefinedCommand, () => undefined))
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

  describe('when withConcurrency() is given a positive integer', () => {
    it.each([1, 10])('should accept %p', concurrency => {
      expect(() => sut.withConcurrency(concurrency)).not.toThrow()
    })
  })
})
