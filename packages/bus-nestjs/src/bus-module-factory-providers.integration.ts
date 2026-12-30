import 'reflect-metadata'

import { Injectable, Provider, Scope } from '@nestjs/common'
import { REQUEST } from '@nestjs/core'
import { Test, TestingModule, TestingModuleBuilder } from '@nestjs/testing'
import {
  BusInstance,
  Handler,
  HandlerNotRecognized,
  InMemoryPersistence,
  InMemoryQueue,
  Workflow,
  WorkflowMapper,
  handlerFor
} from '@node-ts/bus-core'
import { BusHandler } from './bus-handler'
import { BusModule } from './bus-module'
import { BusWorkflow } from './bus-workflow'
import { BusNotRegistered } from './error'
import { getBusToken } from './get-bus-token'
import {
  CheckingQueue,
  FulfilmentState,
  OrderPlaced,
  Recorder,
  RecordingLogger,
  messageTypes,
  recorderModule,
  testLogger
} from './test'

interface ClassOptions {
  bus?: string
  generatedTypes?: true
}

const handlerClass = ({ bus, generatedTypes }: ClassOptions = {}) => {
  class ScopedHandler implements Handler<OrderPlaced> {
    constructor(protected readonly recorder: Recorder) {}

    get messageType() {
      return OrderPlaced
    }

    async handle(event: OrderPlaced): Promise<void> {
      this.recorder.record({ by: 'class', message: event })
    }
  }
  if (generatedTypes) {
    BusHandler({ bus, generatedTypes })(ScopedHandler)
  } else {
    BusHandler({ bus })(ScopedHandler)
  }
  return ScopedHandler
}

const workflowClass = ({ bus, generatedTypes }: ClassOptions = {}) => {
  class ScopedWorkflow extends Workflow<FulfilmentState> {
    constructor(protected readonly recorder: Recorder) {
      super()
    }

    configureWorkflow(
      mapper: WorkflowMapper<FulfilmentState, ScopedWorkflow>
    ): void {
      mapper.withState(FulfilmentState).startedBy(OrderPlaced, 'start')
    }

    async start(event: OrderPlaced): Promise<Partial<FulfilmentState>> {
      this.recorder.record({ by: 'class', message: event })
      return { orderId: event.orderId }
    }
  }
  if (generatedTypes) {
    BusWorkflow({ bus, generatedTypes })(ScopedWorkflow)
  } else {
    BusWorkflow({ bus })(ScopedWorkflow)
  }
  return ScopedWorkflow
}

type DecoratedClass =
  ReturnType<typeof handlerClass> | ReturnType<typeof workflowClass>

/**
 * A factory provider of the class, under its own token, which creates an instance of it
 */
const factoryOf = (
  type: DecoratedClass,
  scope = Scope.REQUEST,
  inject: any[] = []
): Provider => ({
  provide: type,
  scope,
  inject: [Recorder, ...inject],
  useFactory: (recorder: Recorder) => new type(recorder)
})

/**
 * An object that does what the classes do, without being an instance of either
 */
const standIn = (by: string, recorder?: Recorder) => ({
  handle: async (message: OrderPlaced) => recorder?.record({ by, message }),
  start: async (message: OrderPlaced) => {
    recorder?.record({ by, message })
    return {}
  }
})

interface RunOptions {
  providers: Provider[]
  imports?: NonNullable<
    Parameters<typeof Test.createTestingModule>[0]['imports']
  >
  buses?: (string | undefined)[]
  override?: (builder: TestingModuleBuilder) => TestingModuleBuilder
}

/**
 * Starts an application, publishes `OrderPlaced` to each of its buses, and waits for them to handle it
 */
const run = async ({
  providers,
  imports = [],
  buses = [undefined],
  override = builder => builder
}: RunOptions) => {
  const logger = new RecordingLogger()
  const queues = buses.map(() => new InMemoryQueue())
  const app: TestingModule = await override(
    Test.createTestingModule({
      imports: [
        recorderModule(),
        ...buses.map((name, index) =>
          BusModule.forRoot({
            name,
            configure: configuration =>
              configuration.withTransport(queues[index]!)
          })
        ),
        ...imports
      ],
      providers
    })
  )
    .setLogger(logger)
    .compile()
  await app.init()
  for (const [index, name] of buses.entries()) {
    const bus = app.get<BusInstance>(getBusToken(name), { strict: false })
    await bus.publish(new OrderPlaced('order-1'))
    await queues[index]!.idle()
  }
  const recorder = app.get(Recorder, { strict: false })
  await app.close()
  app.useLogger(testLogger())
  return {
    handledBy: recorder.recordings.map(r => r.by),
    warnings: logger.calls
      .filter(([level]) => level === 'warn')
      .map(([, message, context]) => [message, context])
  }
}

type Result = Awaited<ReturnType<typeof run>>

/**
 * Initializes an application that should fail to, and gets why, with the errors it logged
 */
const failToStart = async (
  providers: Provider[],
  busModule = BusModule.forRoot({
    configure: c => c.withTransport(new InMemoryQueue())
  })
) => {
  const logger = new RecordingLogger()
  const app = await Test.createTestingModule({
    imports: [recorderModule(), busModule],
    providers
  })
    .setLogger(logger)
    .compile()
  let error: Error | undefined
  try {
    await app.init()
    await app.close()
  } catch (e) {
    error = e as Error
  }
  app.useLogger(testLogger())
  return {
    error,
    errors: logger.calls.filter(([level]) => level === 'error')
  }
}

type FailedStart = Awaited<ReturnType<typeof failToStart>>

const startFailureLog = (name: string) => [
  'error',
  expect.stringContaining(
    `The bus failed to start with ${name}, registered from factory providers`
  ),
  expect.objectContaining({ bus: 'default', providers: [name] }),
  '@node-ts/bus-nestjs:bus-lifecycle-host'
]

const PROVISION =
  'run `bus provision` unless the bus auto-provisions, and if the bus has message types, generate them for its messages'

const warning = (
  name: string,
  decorator: string,
  listing: string,
  bus = 'default',
  register = ''
) => [
  `${name} has ${decorator}, but BusModule didn't register it. Unless it's added to the bus in configure, or another handler calls it, its messages aren't handled by it. To register it, ${register}list it in BusModule.forFeature(${listing}), ${PROVISION}`,
  { bus, provider: name }
]

/**
 * Factories that Nest's discovery misses on every version
 */
const missed: [string, (type: DecoratedClass) => Provider][] = [
  ['is request-scoped', type => factoryOf(type)],
  ['is transient', type => factoryOf(type, Scope.TRANSIENT)],
  ['injects REQUEST', type => factoryOf(type, Scope.DEFAULT, [REQUEST])]
]

describe.each([
  ['BusHandler', 'handlers', handlerClass],
  ['BusWorkflow', 'workflows', workflowClass]
] as const)('BusModule with @%s()', (decorator, key, createClass) => {
  const decoratorName = `@${decorator}()`

  describe.each(missed)(
    'when the factory of a decorated class %s',
    (_variant, provide) => {
      let result: Result
      let listed: Result

      beforeAll(async () => {
        const type = createClass()
        result = await run({ providers: [provide(type)] })
        const listedType = createClass()
        listed = await run({
          providers: [provide(listedType)],
          imports: [BusModule.forFeature({ [key]: [listedType] })]
        })
      })

      it('should handle the message once, without a warning', () => {
        expect(result).toEqual({ handledBy: ['class'], warnings: [] })
      })

      it('should handle the message once when also listed in forFeature()', () => {
        expect(listed).toEqual({ handledBy: ['class'], warnings: [] })
      })
    }
  )

  describe('when a singleton factory provides a decorated class', () => {
    let result: Result

    beforeAll(async () => {
      result = await run({
        providers: [factoryOf(createClass(), Scope.DEFAULT)]
      })
    })

    it('should handle the message once, without a warning', () => {
      expect(result).toEqual({ handledBy: ['class'], warnings: [] })
    })
  })

  describe('when a factory returns an object that is not an instance of the class', () => {
    let result: Result
    let name: string

    beforeAll(async () => {
      const type = createClass()
      name = type.name
      result = await run({
        providers: [
          {
            provide: type,
            inject: [Recorder],
            useFactory: (recorder: Recorder) => standIn('stand-in', recorder)
          }
        ]
      })
    })

    it('should not register it, and warn once with how to', () => {
      expect(result).toEqual({
        handledBy: [],
        warnings: [warning(name, decoratorName, `{ ${key}: [${name}] }`)]
      })
    })
  })

  describe('when a test overrides the class with a value', () => {
    let result: Result

    beforeAll(async () => {
      const type = createClass()
      result = await run({
        providers: [factoryOf(type)],
        override: builder =>
          builder.overrideProvider(type).useValue(standIn('mock'))
      })
    })

    it('should neither register it nor warn', () => {
      expect(result).toEqual({ handledBy: [], warnings: [] })
    })
  })

  describe.each([
    ['request-scoped', Scope.REQUEST],
    ['transient', Scope.TRANSIENT]
  ])(
    'when a test overrides a %s class provider with a factory',
    (_description, scope) => {
      let result: Result

      beforeAll(async () => {
        const type = createClass()
        Injectable({ scope })(type)
        Reflect.defineMetadata('design:paramtypes', [Recorder], type)
        result = await run({
          providers: [type],
          override: builder =>
            builder.overrideProvider(type).useFactory({
              factory: () => standIn('mock')
            })
        })
      })

      it('should neither register it nor warn', () => {
        expect(result).toEqual({ handledBy: [], warnings: [] })
      })
    }
  )

  describe.each([
    ['request-scoped', Scope.REQUEST],
    ['transient', Scope.TRANSIENT]
  ])(
    'when a %s factory provides a class of a named bus',
    (_description, scope) => {
      let billed: Recorder['recordings']
      let others: Recorder['recordings']

      beforeAll(async () => {
        const queues = [new InMemoryQueue(), new InMemoryQueue()]
        const app = await Test.createTestingModule({
          imports: [
            recorderModule(),
            BusModule.forRoot({
              configure: c => c.withTransport(queues[0]!)
            }),
            BusModule.forRoot({
              name: 'billing',
              configure: c => c.withTransport(queues[1]!)
            })
          ],
          providers: [factoryOf(createClass({ bus: 'billing' }), scope)]
        })
          .setLogger(new RecordingLogger())
          .compile()
        await app.init()
        const { recordings } = app.get(Recorder, { strict: false })
        const publish = async (name: string | undefined, index: number) => {
          await app
            .get<BusInstance>(getBusToken(name), { strict: false })
            .publish(new OrderPlaced('order-1'))
          await queues[index]!.idle()
          return recordings.splice(0)
        }
        others = await publish(undefined, 0)
        billed = await publish('billing', 1)
        await app.close()
      })

      it('should handle what is published to that bus', () => {
        expect(billed).toHaveLength(1)
      })

      it('should not handle what is published to the default bus', () => {
        expect(others).toHaveLength(0)
      })
    }
  )

  describe.each(missed)(
    'when the bus of a class whose factory %s is not registered',
    (_variant, provide) => {
      let failure: FailedStart
      let name: string

      beforeAll(async () => {
        const type = createClass({ bus: 'billing' })
        name = type.name
        failure = await failToStart([provide(type)])
      })

      it('should fail to start, naming the bus and the class', () => {
        expect(failure.error).toBeInstanceOf(BusNotRegistered)
        expect(failure.error).toMatchObject({
          busName: 'billing',
          registeredBy: [name]
        })
      })
    }
  )

  describe('when the bus of a stand-in for a class is not registered', () => {
    let result: Result
    let name: string

    beforeAll(async () => {
      const type = createClass({ bus: 'billing' })
      name = type.name
      result = await run({
        providers: [{ provide: type, useFactory: () => standIn('stand-in') }]
      })
    })

    it('should start, and say to register the bus too', () => {
      expect(result.warnings).toEqual([
        warning(
          name,
          decoratorName,
          `{ bus: 'billing', ${key}: [${name}] }`,
          'billing',
          "register that bus with BusModule.forRoot({ name: 'billing' }), "
        )
      ])
    })
  })

  describe('when the class is listed with a bus other than the one it is decorated for', () => {
    let result: Result

    beforeAll(async () => {
      const type = createClass()
      result = await run({
        providers: [factoryOf(type)],
        buses: [undefined, 'billing'],
        imports: [BusModule.forFeature({ bus: 'billing', [key]: [type] })]
      })
    })

    it('should not warn', () => {
      expect(result).toEqual({ handledBy: ['class'], warnings: [] })
    })
  })
})

describe('BusModule', () => {
  describe('when a decorated class from a factory is registered with handlerFor()', () => {
    let result: Result

    beforeAll(async () => {
      const type = handlerClass()
      result = await run({
        providers: [factoryOf(type)],
        imports: [
          BusModule.forFeature({ handlers: [handlerFor(OrderPlaced, type)] })
        ]
      })
    })

    it('should handle the message once, without a warning', () => {
      expect(result).toEqual({ handledBy: ['class'], warnings: [] })
    })
  })

  describe.each([
    ['singleton', Scope.DEFAULT],
    ['request-scoped', Scope.REQUEST]
  ])(
    'when a decorated class is an alias of a %s decorated subclass',
    (_scope, scope) => {
      let result: Result
      let subclassName: string

      beforeAll(async () => {
        const Base = handlerClass()
        class Audited extends Base {
          override async handle(message: OrderPlaced): Promise<void> {
            this.recorder.record({ by: 'audited', message })
          }
        }
        Injectable({ scope })(Audited)
        Reflect.defineMetadata('design:paramtypes', [Recorder], Audited)
        BusHandler()(Audited)
        subclassName = Audited.name
        result = await run({
          providers: [Audited, { provide: Base, useExisting: Audited }]
        })
      })

      it('should handle the message once, without a warning', () => {
        expect(subclassName).toEqual('Audited')
        expect(result).toEqual({ handledBy: ['audited'], warnings: [] })
      })
    }
  )

  describe('when a request-scoped factory provides a decorated class the bus cannot call', () => {
    class ArrowPropertyHandler implements Handler<OrderPlaced> {
      messageType = OrderPlaced
      handle = async (): Promise<void> => undefined
    }
    let failure: FailedStart

    beforeAll(async () => {
      Injectable()(ArrowPropertyHandler)
      BusHandler()(ArrowPropertyHandler)
      failure = await failToStart([
        {
          provide: ArrowPropertyHandler,
          scope: Scope.REQUEST,
          useFactory: () => new ArrowPropertyHandler()
        }
      ])
    })

    it('should fail to start with what to fix', () => {
      expect(failure.error).toBeInstanceOf(HandlerNotRecognized)
    })

    it('should log the class', () => {
      expect(failure.errors).toContainEqual(
        startFailureLog('ArrowPropertyHandler')
      )
    })
  })

  describe('when a request-scoped factory provides a workflow that configure adds', () => {
    let result: Result

    beforeAll(async () => {
      const type = workflowClass()
      const queue = new InMemoryQueue()
      const logger = new RecordingLogger()
      const app = await Test.createTestingModule({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: c => c.withTransport(queue).withWorkflow(type)
          })
        ],
        providers: [factoryOf(type)]
      })
        .setLogger(logger)
        .compile()
      await app.init()
      await app.get(BusInstance).publish(new OrderPlaced('order-1'))
      await queue.idle()
      result = {
        handledBy: app
          .get(Recorder, { strict: false })
          .recordings.map(r => r.by),
        warnings: logger.calls.filter(([level]) => level === 'warn')
      }
      await app.close()
      app.useLogger(testLogger())
    })

    it('should handle the message once, without a warning', () => {
      expect(result).toEqual({ handledBy: ['class'], warnings: [] })
    })
  })

  describe.each([
    [
      'lacks its subscription',
      () =>
        BusModule.forRoot({
          configure: c => c.withTransport(new CheckingQueue([]))
        }),
      'Missing subscriptions: @node-ts/bus-nestjs/order-placed'
    ],
    [
      'has message types without its message',
      () =>
        BusModule.forRoot({
          configure: c =>
            c
              .withTransport(new InMemoryQueue())
              .withMessageTypes({ ...messageTypes, messages: {} })
        }),
      'The bus has no message types for: @node-ts/bus-nestjs/order-placed'
    ],
    [
      'only schedules',
      () =>
        BusModule.forRoot({
          configure: c =>
            c
              .withTransport(new InMemoryQueue())
              .withPersistence(new InMemoryPersistence())
              .asScheduler()
        }),
      "can't also use withHandler()"
    ]
  ])(
    'when the bus of a newly registered class %s',
    (_description, createBusModule, expected) => {
      let failure: FailedStart
      let name: string

      beforeAll(async () => {
        const type = handlerClass()
        name = type.name
        failure = await failToStart([factoryOf(type)], createBusModule())
      })

      it('should fail to start with what is missing', () => {
        expect(failure.error?.message).toContain(expected)
      })

      it('should log the class, and how to fix it', () => {
        expect(failure.errors).toContainEqual(startFailureLog(name))
      })
    }
  )
})
