import 'reflect-metadata'

import { Injectable, Provider, Scope } from '@nestjs/common'
import { REQUEST } from '@nestjs/core'
import { Test, TestingModule } from '@nestjs/testing'
import {
  BusInstance,
  Handler,
  InMemoryQueue,
  Workflow,
  WorkflowMapper,
  handlerFor
} from '@node-ts/bus-core'
import { BusHandler } from './bus-handler'
import { BusModule } from './bus-module'
import { BusWorkflow } from './bus-workflow'
import { getBusToken } from './get-bus-token'
import {
  FulfilmentState,
  OrderPlaced,
  Recorder,
  RecordingLogger,
  recorderModule,
  testLogger
} from './test'

const handlerClass = (bus?: string) => {
  class ScopedHandler implements Handler<OrderPlaced> {
    constructor(private readonly recorder: Recorder) {}

    get messageType() {
      return OrderPlaced
    }

    async handle(event: OrderPlaced): Promise<void> {
      this.recorder.record({ by: 'class', message: event, detail: this })
    }
  }
  BusHandler({ bus })(ScopedHandler)
  return ScopedHandler
}

const workflowClass = (bus?: string) => {
  class ScopedWorkflow extends Workflow<FulfilmentState> {
    constructor(private readonly recorder: Recorder) {
      super()
    }

    configureWorkflow(
      mapper: WorkflowMapper<FulfilmentState, ScopedWorkflow>
    ): void {
      mapper.withState(FulfilmentState).startedBy(OrderPlaced, 'start')
    }

    async start(event: OrderPlaced): Promise<Partial<FulfilmentState>> {
      this.recorder.record({ by: 'class', message: event, detail: this })
      return { orderId: event.orderId }
    }
  }
  BusWorkflow({ bus })(ScopedWorkflow)
  return ScopedWorkflow
}

type DecoratedClass =
  ReturnType<typeof handlerClass> | ReturnType<typeof workflowClass>

/**
 * A factory provider of the class, under its own token, which creates an instance of it
 */
const factoryOf = (
  type: DecoratedClass,
  scope = Scope.DEFAULT,
  inject: any[] = []
): Provider => ({
  provide: type,
  scope,
  inject: [Recorder, ...inject],
  useFactory: (recorder: Recorder) => new type(recorder)
})

/**
 * A factory provider that returns an object that does what the class does, without being an instance of it
 */
const plainObjectOf = (type: DecoratedClass): Provider => {
  const record = async (recorder: Recorder, message: OrderPlaced) =>
    recorder.record({ by: 'plain object', message })
  return {
    provide: type,
    inject: [Recorder],
    useFactory: (recorder: Recorder) => ({
      handle: (message: OrderPlaced) => record(recorder, message),
      start: async (message: OrderPlaced) => {
        await record(recorder, message)
        return {}
      }
    })
  }
}

const unrecognisedWarning = (name: string, bus = 'default') => [
  'warn',
  expect.stringContaining(name),
  expect.objectContaining({ bus, provider: name }),
  '@node-ts/bus-nestjs:bus-lifecycle-host'
]

/**
 * Starts an application, publishes `OrderPlaced` to the default bus and any named ones, and waits for them to handle it
 */
const run = async (
  providers: Provider[],
  imports: Parameters<typeof Test.createTestingModule>[0]['imports'] = [],
  buses: string[] = [],
  publishes = 1
) => {
  const logger = new RecordingLogger()
  const queues = [new InMemoryQueue(), ...buses.map(() => new InMemoryQueue())]
  const names = [undefined, ...buses]
  const app: TestingModule = await Test.createTestingModule({
    imports: [
      recorderModule(),
      ...names.map((name, index) =>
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
    .setLogger(logger)
    .compile()
  await app.init()
  for (const [index, name] of names.entries()) {
    const bus = app.get<BusInstance>(getBusToken(name), { strict: false })
    for (let count = 0; count < publishes; count++) {
      await bus.publish(new OrderPlaced(`order-${count}`))
    }
    await queues[index]!.idle()
  }
  const recorder = app.get(Recorder, { strict: false })
  await app.close()
  app.useLogger(testLogger())
  return { recordings: recorder.recordings, warnings: logger.calls }
}

const variants: [string, (type: DecoratedClass) => Provider][] = [
  ['default scope', type => factoryOf(type)],
  ['request scope', type => factoryOf(type, Scope.REQUEST)],
  ['transient scope', type => factoryOf(type, Scope.TRANSIENT)],
  [
    'default scope that injects REQUEST',
    type => factoryOf(type, Scope.DEFAULT, [REQUEST])
  ]
]

describe.each([
  ['BusHandler', 'handlers', handlerClass],
  ['BusWorkflow', 'workflows', workflowClass]
] as const)('BusModule with @%s()', (_, key, createClass) => {
  describe.each(variants)(
    'when a factory of %s provides the class',
    (_variant, provide) => {
      let decorated: Awaited<ReturnType<typeof run>>
      let listed: Awaited<ReturnType<typeof run>>

      beforeAll(async () => {
        const type = createClass()
        decorated = await run([provide(type)])
        const listedType = createClass()
        listed = await run(
          [provide(listedType)],
          [BusModule.forFeature({ [key]: [listedType] })]
        )
      })

      it('should handle the message once when decorated', () => {
        expect(decorated.recordings.map(r => r.by)).toEqual(['class'])
      })

      it('should handle the message once when also listed in forFeature()', () => {
        expect(listed.recordings.map(r => r.by)).toEqual(['class'])
      })
    }
  )

  describe('when a factory returns a plain object', () => {
    let decorated: Awaited<ReturnType<typeof run>>
    let listed: Awaited<ReturnType<typeof run>>
    let name: string

    beforeAll(async () => {
      const type = createClass()
      name = type.name
      decorated = await run([plainObjectOf(type)])
      const listedType = createClass()
      listed = await run(
        [plainObjectOf(listedType)],
        [BusModule.forFeature({ [key]: [listedType] })]
      )
    })

    it('should not register it, as before', () => {
      expect(decorated.recordings).toEqual([])
    })

    it('should warn, naming the provider and forFeature()', () => {
      expect(decorated.warnings).toContainEqual(unrecognisedWarning(name))
      expect(decorated.warnings).toContainEqual([
        'warn',
        expect.stringContaining(`BusModule.forFeature({ ${key}: [${name}] })`),
        expect.anything(),
        expect.anything()
      ])
    })

    it('should handle it without a warning when listed in forFeature()', () => {
      expect(listed.recordings.map(r => r.by)).toEqual(['plain object'])
      expect(listed.warnings.filter(([level]) => level === 'warn')).toEqual([])
    })
  })

  describe('when a request-scoped factory provides a class of a named bus', () => {
    let result: Awaited<ReturnType<typeof run>>

    beforeAll(async () => {
      const type = createClass('billing')
      result = await run([factoryOf(type, Scope.REQUEST)], [], ['billing'])
    })

    it('should register it with that bus only', () => {
      expect(result.recordings).toHaveLength(1)
    })
  })

  describe('when a request-scoped factory provides a class of a bus that is not registered', () => {
    let result: Awaited<ReturnType<typeof run>>
    let name: string

    beforeAll(async () => {
      const type = createClass('billing')
      name = type.name
      result = await run([factoryOf(type, Scope.REQUEST)])
    })

    it('should start, and warn that it is not registered', () => {
      expect(result.warnings).toContainEqual(
        unrecognisedWarning(name, 'billing')
      )
    })
  })

  describe('when a request-scoped factory provides a class that handles several messages', () => {
    let result: Awaited<ReturnType<typeof run>>

    beforeAll(async () => {
      result = await run([factoryOf(createClass(), Scope.REQUEST)], [], [], 2)
    })

    it('should give each delivery an instance of its own', () => {
      expect(new Set(result.recordings.map(r => r.detail)).size).toEqual(2)
    })
  })
})

describe('BusModule', () => {
  describe('when a request-scoped factory provides a decorated class that handlerFor() also registers', () => {
    let result: Awaited<ReturnType<typeof run>>

    beforeAll(async () => {
      const type = handlerClass()
      result = await run(
        [factoryOf(type, Scope.REQUEST)],
        [BusModule.forFeature({ handlers: [handlerFor(OrderPlaced, type)] })]
      )
    })

    it('should handle the message once', () => {
      expect(result.recordings).toHaveLength(1)
    })
  })

  describe('when a request-scoped factory provides a decorated class the bus cannot call', () => {
    class ArrowPropertyHandler implements Handler<OrderPlaced> {
      messageType = OrderPlaced
      handle = async (): Promise<void> => undefined
    }
    let result: Awaited<ReturnType<typeof run>>

    beforeAll(async () => {
      Injectable()(ArrowPropertyHandler)
      BusHandler()(ArrowPropertyHandler)
      result = await run([
        {
          provide: ArrowPropertyHandler,
          scope: Scope.REQUEST,
          useFactory: () => new ArrowPropertyHandler()
        }
      ])
    })

    it('should start, and warn that it is not registered', () => {
      expect(result.warnings).toContainEqual(
        unrecognisedWarning('ArrowPropertyHandler')
      )
    })
  })
})
