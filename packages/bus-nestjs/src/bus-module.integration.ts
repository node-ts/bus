import 'reflect-metadata'

import {
  BeforeApplicationShutdown,
  Injectable,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  OnModuleDestroy,
  Scope
} from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import {
  Bus,
  BusInstance,
  BusState,
  ContainerRegistrationsMissing,
  Handler,
  HandlerNotRecognized,
  InMemoryQueue,
  Logger,
  MessageTypesMissing,
  handlerFor,
  retry
} from '@node-ts/bus-core'
import { Mock } from 'typemoq'
import { BusHandler } from './bus-handler'
import { BusModule } from './bus-module'
import {
  BusAlreadyRegistered,
  BusClassNotProvided,
  BusFeatureNotStatic,
  BusNotBuilt,
  BusNotRegistered
} from './error'
import { getBusToken } from './get-bus-token'
import { InjectBus } from './inject-bus'
import {
  BillingFactoryHandler,
  BillingFactoryWorkflow,
  BillingHandler,
  ChargeAttempt,
  ChargeAttemptHandler,
  ChargeAttemptWorkflow,
  ChargeCreditCard,
  ChargeCreditCardHandler,
  DECLINED_ONCE,
  FirstScopedHandler,
  FulfilmentWorkflow,
  InjectedScopeFactoryHandler,
  InjectedScopeFactoryWorkflow,
  MessageScope,
  OrderPlaced,
  OrderPlacedHandler,
  ProvisionedQueue,
  Recorder,
  RecordingLogger,
  RequestScopedWorkflow,
  ScopedFactoryHandler,
  ScopedFactoryWorkflow,
  SecondScopedHandler,
  SendInvoice,
  SendInvoiceHandler,
  messageTypes,
  orderPlacedAuditHandler,
  recorderModule,
  sendInvoiceAuditHandler,
  shippingWorkflow,
  testLogger
} from './test'

/**
 * A class handler that no module provides
 */
class UnprovidedHandler implements Handler<ChargeCreditCard> {
  get messageType() {
    return ChargeCreditCard
  }

  async handle(): Promise<void> {
    // Never reached, the bus can't resolve it
  }
}

/**
 * Class handlers whose `handle` only exists on their instances, so the bus can't find it
 */
class ArrowPropertyHandler implements Handler<ChargeCreditCard> {
  messageType = ChargeCreditCard
  handle = async (): Promise<void> => undefined
}
class DecoratedArrowPropertyHandler extends ArrowPropertyHandler {}
BusHandler()(DecoratedArrowPropertyHandler)

/**
 * Compiles a testing module with the tests' logger and runs its bootstrap hooks
 */
const startApp = async (
  metadata: Parameters<typeof Test.createTestingModule>[0]
): Promise<TestingModule> => {
  const app = await Test.createTestingModule(metadata)
    .setLogger(testLogger() || console)
    .compile()
  await app.init()
  return app
}

describe('BusModule', () => {
  describe('when handlers and workflows are registered in every way', () => {
    const queue = new ProvisionedQueue()
    let app: TestingModule
    let bus: BusInstance
    let recorder: Recorder
    let signalListenersBefore: number
    let signalListenersWhileRunning: number

    beforeAll(async () => {
      signalListenersBefore = process.listenerCount('SIGTERM')
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration.withTransport(queue).withMessageTypes(messageTypes)
          }),
          BusModule.forFeature({ handlers: [OrderPlacedHandler] }),
          BusModule.forFeatureAsync({
            inject: [Recorder],
            useFactory: (injected: Recorder) => ({
              handlers: [orderPlacedAuditHandler(injected)],
              workflows: [shippingWorkflow(injected)]
            })
          })
        ],
        providers: [
          ChargeCreditCardHandler,
          OrderPlacedHandler,
          FulfilmentWorkflow,
          MessageScope,
          FirstScopedHandler,
          SecondScopedHandler
        ]
      })
      signalListenersWhileRunning = process.listenerCount('SIGTERM')
      bus = app.get(BusInstance)
      recorder = app.get(Recorder)

      await bus.send(new ChargeCreditCard('order-1', 10))
      await bus.publish(new OrderPlaced('order-1'))
      await bus.publish(new OrderPlaced('order-2'))
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should start the bus when the application bootstraps', () => {
      expect(bus.state).toEqual(BusState.Started)
      expect(queue.calls).toEqual(['start'])
    })

    it('should provide the bus as a BusInstance', () => {
      expect(bus).toBeInstanceOf(BusInstance)
    })

    it('should not listen for interrupt signals, leaving them to Nest', () => {
      expect(signalListenersWhileRunning).toEqual(signalListenersBefore)
    })

    it('should resolve a class handler decorated with @BusHandler() with its dependencies', () => {
      expect(recorder.by(ChargeCreditCardHandler.name)).toHaveLength(1)
    })

    it('should resolve a class handler registered with forFeature()', () => {
      expect(recorder.by(OrderPlacedHandler.name)).toHaveLength(2)
    })

    it('should dispatch to a function handler registered with forFeatureAsync()', () => {
      expect(recorder.by('orderPlacedAuditHandler')).toHaveLength(2)
    })

    it('should start a class workflow decorated with @BusWorkflow()', () => {
      expect(recorder.by(FulfilmentWorkflow.name)).toHaveLength(2)
    })

    it('should start a function workflow registered with forFeatureAsync()', () => {
      expect(recorder.by('shippingWorkflow')).toHaveLength(2)
    })

    it('should give the handlers of one message the same request-scoped provider, with the message as the request', () => {
      for (const orderId of ['order-1', 'order-2']) {
        const [first] = recorder
          .by(FirstScopedHandler.name)
          .filter(({ message }) => (message as OrderPlaced).orderId === orderId)
        const [second] = recorder
          .by(SecondScopedHandler.name)
          .filter(({ message }) => (message as OrderPlaced).orderId === orderId)
        const scope = first.detail as MessageScope
        expect(scope).toBeInstanceOf(MessageScope)
        expect(second.detail).toBe(scope)
        expect(scope.request.message).toMatchObject({ orderId })
        expect(scope.request.attributes?.messageId).toEqual(expect.any(String))
      }
    })

    it('should give each message a request scope of its own', () => {
      const [first, second] = recorder.by(FirstScopedHandler.name)
      expect(first.detail).not.toBe(second.detail)
    })
  })

  describe.each([
    ['request-scoped', Scope.REQUEST],
    ['transient', Scope.TRANSIENT]
  ])(
    'when decorated classes are provided by %s factories under their class tokens',
    (_scopeName, scope) => {
      const queue = new ProvisionedQueue()
      let app: TestingModule
      let recorder: Recorder

      beforeAll(async () => {
        app = await startApp({
          imports: [
            recorderModule(),
            BusModule.forRoot({
              configure: configuration =>
                configuration
                  .withTransport(queue)
                  .withMessageTypes(messageTypes)
            })
          ],
          providers: [
            {
              provide: ScopedFactoryHandler,
              scope,
              inject: [Recorder],
              useFactory: (injected: Recorder) =>
                new ScopedFactoryHandler(injected)
            },
            {
              provide: ScopedFactoryWorkflow,
              scope,
              inject: [Recorder],
              useFactory: (injected: Recorder) =>
                new ScopedFactoryWorkflow(injected)
            }
          ]
        })
        recorder = app.get(Recorder)
        const bus = app.get(BusInstance)
        await bus.publish(new OrderPlaced('order-1'))
        await bus.publish(new OrderPlaced('order-2'))
        await queue.idle()
      })

      afterAll(async () => app.close())

      it('should handle messages with the decorated handler', () => {
        expect(
          recorder
            .by(ScopedFactoryHandler.name)
            .map(({ message }) => (message as OrderPlaced).orderId)
        ).toEqual(['order-1', 'order-2'])
      })

      it('should start workflows with the decorated workflow', () => {
        expect(
          recorder
            .by(ScopedFactoryWorkflow.name)
            .map(({ message }) => (message as OrderPlaced).orderId)
        ).toEqual(['order-1', 'order-2'])
      })

      it('should create a handler and workflow instance for each delivery', () => {
        const handlerInstances = recorder
          .by(ScopedFactoryHandler.name)
          .map(({ detail }) => detail)
        expect(handlerInstances).toHaveLength(2)
        expect(handlerInstances[0]).not.toBe(handlerInstances[1])
        const workflowInstances = recorder
          .by(ScopedFactoryWorkflow.name)
          .map(({ detail }) => detail)
        expect(workflowInstances).toHaveLength(2)
        expect(workflowInstances[0]).not.toBe(workflowInstances[1])
      })
    }
  )

  describe('when a default-scope factory provider injects a request-scoped provider', () => {
    const queue = new InMemoryQueue()
    let app: TestingModule
    let recorder: Recorder

    const scopeFor = (by: string, orderId: string): unknown => {
      const [recording] = recorder
        .by(by)
        .filter(({ message }) => (message as OrderPlaced).orderId === orderId)
      return recording?.detail
    }

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration.withTransport(queue).withMessageTypes(messageTypes)
          })
        ],
        providers: [
          MessageScope,
          {
            provide: InjectedScopeFactoryHandler,
            inject: [Recorder, MessageScope],
            useFactory: (injected: Recorder, scope: MessageScope) =>
              new InjectedScopeFactoryHandler(injected, scope)
          },
          {
            provide: InjectedScopeFactoryWorkflow,
            inject: [Recorder, MessageScope],
            useFactory: (injected: Recorder, scope: MessageScope) =>
              new InjectedScopeFactoryWorkflow(injected, scope)
          }
        ]
      })
      recorder = app.get(Recorder)
      const bus = app.get(BusInstance)
      await bus.publish(new OrderPlaced('order-1'))
      await bus.publish(new OrderPlaced('order-2'))
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should handle messages with the decorated handler', () => {
      expect(
        recorder
          .by(InjectedScopeFactoryHandler.name)
          .map(({ message }) => (message as OrderPlaced).orderId)
      ).toEqual(['order-1', 'order-2'])
    })

    it('should start workflows with the decorated workflow', () => {
      expect(
        recorder
          .by(InjectedScopeFactoryWorkflow.name)
          .map(({ message }) => (message as OrderPlaced).orderId)
      ).toEqual(['order-1', 'order-2'])
    })

    it('should give the handler and workflow of a delivery the same request scope, and each delivery its own', () => {
      for (const orderId of ['order-1', 'order-2']) {
        const handlerScope = scopeFor(
          InjectedScopeFactoryHandler.name,
          orderId
        ) as MessageScope
        const workflowScope = scopeFor(
          InjectedScopeFactoryWorkflow.name,
          orderId
        )
        expect(handlerScope).toBeInstanceOf(MessageScope)
        expect(workflowScope).toBe(handlerScope)
        expect(handlerScope.request.message).toMatchObject({ orderId })
      }
      expect(scopeFor(InjectedScopeFactoryHandler.name, 'order-1')).not.toBe(
        scopeFor(InjectedScopeFactoryHandler.name, 'order-2')
      )
    })
  })

  describe('when a decorated class is found by both metadata and token lookups', () => {
    const queue = new InMemoryQueue()
    let app: TestingModule
    let recorder: Recorder

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration.withTransport(queue).withMessageTypes(messageTypes)
          })
        ],
        providers: [
          {
            provide: ScopedFactoryHandler,
            inject: [Recorder],
            useFactory: (injected: Recorder) =>
              new ScopedFactoryHandler(injected)
          },
          {
            provide: ScopedFactoryWorkflow,
            inject: [Recorder],
            useFactory: (injected: Recorder) =>
              new ScopedFactoryWorkflow(injected)
          }
        ]
      })
      recorder = app.get(Recorder)
      await app.get(BusInstance).publish(new OrderPlaced('order-1'))
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should handle the message once with the decorated handler', () => {
      expect(recorder.by(ScopedFactoryHandler.name)).toHaveLength(1)
    })

    it('should start the workflow once', () => {
      expect(recorder.by(ScopedFactoryWorkflow.name)).toHaveLength(1)
    })
  })

  describe('when factory-provided decorated classes target a named bus', () => {
    const defaultQueue = new InMemoryQueue()
    const billingQueue = new InMemoryQueue()
    let app: TestingModule
    let recorder: Recorder

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration
                .withTransport(defaultQueue)
                .withMessageTypes(messageTypes)
          }),
          BusModule.forRoot({
            name: 'billing',
            configure: configuration =>
              configuration
                .withTransport(billingQueue)
                .withMessageTypes(messageTypes)
          })
        ],
        providers: [
          {
            provide: BillingFactoryHandler,
            scope: Scope.REQUEST,
            inject: [Recorder],
            useFactory: (injected: Recorder) =>
              new BillingFactoryHandler(injected)
          },
          {
            provide: BillingFactoryWorkflow,
            scope: Scope.REQUEST,
            inject: [Recorder],
            useFactory: (injected: Recorder) =>
              new BillingFactoryWorkflow(injected)
          }
        ]
      })
      recorder = app.get(Recorder)
      await app.get(BusInstance).publish(new OrderPlaced('default-order'))
      await app
        .get<BusInstance>(getBusToken('billing'))
        .publish(new OrderPlaced('billing-order'))
      await Promise.all([defaultQueue.idle(), billingQueue.idle()])
    })

    afterAll(async () => app.close())

    it('should handle and start the workflow only with the named bus', () => {
      expect(
        recorder
          .by(BillingFactoryHandler.name)
          .map(({ message }) => (message as OrderPlaced).orderId)
      ).toEqual(['billing-order'])
      expect(
        recorder
          .by(BillingFactoryWorkflow.name)
          .map(({ message }) => (message as OrderPlaced).orderId)
      ).toEqual(['billing-order'])
    })
  })

  describe('when a message is declared with a schema', () => {
    const queue = new ProvisionedQueue()
    let app: TestingModule
    let recorder: Recorder

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration
                .withTransport(queue)
                .withLogger(() => Mock.ofType<Logger>().object)
          }),
          BusModule.forFeatureAsync({
            inject: [Recorder],
            useFactory: (injected: Recorder) => ({
              handlers: [sendInvoiceAuditHandler(injected)]
            })
          })
        ],
        providers: [SendInvoiceHandler]
      })
      recorder = app.get(Recorder)
      const bus = app.get(BusInstance)
      await bus.send(SendInvoice({ dueAt: '2026-01-01T00:00:00.000Z' }))
      await bus.send({
        ...SendInvoice({ dueAt: '2026-01-01T00:00:00.000Z' }),
        dueAt: 'soon'
      })
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should give its handlers the output, without message types', () => {
      expect(recorder.recordings.map(({ by }) => by).sort()).toEqual([
        SendInvoiceHandler.name,
        'sendInvoiceAuditHandler'
      ])
      recorder.recordings.forEach(({ detail }) =>
        expect(detail).toEqual('2026-01-01T00:00:00.000Z')
      )
    })

    it('should dead-letter one that does not match', () => {
      expect(queue.deadLetterQueueDepth).toEqual(1)
    })
  })

  describe('when request-scoped providers handle a message that is retried and sent again', () => {
    const queue = new ProvisionedQueue()
    const declinedOnce = new ChargeCreditCard(DECLINED_ONCE, 10)
    const sentTwice = new ChargeCreditCard('sent-twice', 10)
    let app: TestingModule
    let recorder: Recorder

    /**
     * What the handler and workflow recorded for one order, in the order they handled its deliveries
     */
    const attemptsFor = (command: ChargeCreditCard) => {
      const of = (name: string) =>
        recorder
          .by(name)
          .filter(({ message }) => message === command)
          .map(({ detail }) => detail as ChargeAttempt)
      return {
        handler: of(ChargeAttemptHandler.name),
        workflow: of(ChargeAttemptWorkflow.name)
      }
    }

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration
                .withTransport(queue)
                .withMessageTypes(messageTypes)
                .withLogger(() => Mock.ofType<Logger>().object)
                .withRecoverability(() => retry(0))
          }),
          BusModule.forFeature({
            handlers: [ChargeAttemptHandler],
            workflows: [ChargeAttemptWorkflow]
          })
        ],
        providers: [ChargeAttempt, ChargeAttemptHandler, ChargeAttemptWorkflow]
      })
      recorder = app.get(Recorder)
      const bus = app.get(BusInstance)

      await bus.send(declinedOnce)
      await queue.idle()
      await bus.send(sentTwice)
      await bus.send(sentTwice)
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should give the retry a request scope of its own, without the state of the attempt that failed', () => {
      const { handler } = attemptsFor(declinedOnce)
      expect(handler).toHaveLength(2)
      const [failed, retried] = handler
      expect(retried).not.toBe(failed)
      expect(retried.charges).toEqual([DECLINED_ONCE])
    })

    it('should give each send of the same message a request scope of its own', () => {
      const { handler } = attemptsFor(sentTwice)
      expect(handler).toHaveLength(2)
      const [first, second] = handler
      expect(second).not.toBe(first)
      expect(second.charges).toEqual(['sent-twice'])
    })

    it('should give the handler and workflow of each delivery the same request scope, with the message as the request', () => {
      for (const command of [declinedOnce, sentTwice]) {
        const { handler, workflow } = attemptsFor(command)
        expect(workflow).toHaveLength(2)
        workflow.forEach((attempt, delivery) => {
          expect(attempt).toBe(handler[delivery])
          expect(attempt.request.message).toBe(command)
        })
      }
    })
  })

  describe('when the application shuts down while a message is being handled', () => {
    const events: string[] = []
    let bus: BusInstance

    /**
     * A queue that lets the handler finish once the bus stops it, so the message is in flight while Nest runs the
     * other modules' onModuleDestroy
     */
    class GatedQueue extends ProvisionedQueue {
      constructor(private readonly onStop: () => void) {
        super(events)
      }

      async stop(): Promise<void> {
        await super.stop()
        this.onStop()
      }
    }

    /**
     * A provider of a feature module, such as a database client, that records Nest's shutdown hooks
     */
    class Database
      implements
        OnModuleDestroy,
        BeforeApplicationShutdown,
        OnApplicationShutdown
    {
      onModuleDestroy(): void {
        events.push('database onModuleDestroy')
      }

      beforeApplicationShutdown(): void {
        events.push('database beforeApplicationShutdown')
      }

      onApplicationShutdown(): void {
        events.push('database onApplicationShutdown')
      }
    }
    class DatabaseModule {}

    beforeAll(async () => {
      let release: () => void = () => undefined
      const released = new Promise<void>(resolve => (release = resolve))
      let handling: () => void = () => undefined
      const handlerStarted = new Promise<void>(resolve => (handling = resolve))
      const queue = new GatedQueue(() => release())

      const app = await startApp({
        imports: [
          { module: DatabaseModule, providers: [Database] },
          BusModule.forRoot({
            configure: configuration =>
              configuration
                .withTransport(queue)
                .withMessageTypes(messageTypes)
                .withHandler(
                  handlerFor(ChargeCreditCard, async () => {
                    events.push('handler started')
                    handling()
                    await released
                    events.push('handler finished')
                  })
                )
          })
        ]
      })
      bus = app.get(BusInstance)
      await bus.send(new ChargeCreditCard('order-1', 10))
      await handlerStarted
      await app.close()
    })

    it('should stop the bus after the onModuleDestroy of other modules, finishing the message before their later shutdown hooks', () => {
      expect(events).toEqual([
        'start',
        'handler started',
        'database onModuleDestroy',
        'stop',
        'handler finished',
        'database beforeApplicationShutdown',
        'database onApplicationShutdown',
        'dispose'
      ])
    })

    it('should leave the bus stopped', () => {
      expect(bus.state).toEqual(BusState.Stopped)
    })
  })

  describe('when a provider of another module sends a message as the application bootstraps', () => {
    const queue = new ProvisionedQueue()
    let app: TestingModule

    class Greeting implements OnApplicationBootstrap {
      async onApplicationBootstrap(): Promise<void> {
        await app.get(BusInstance).send(new ChargeCreditCard('greeting', 10))
      }
    }
    class GreetingModule {}

    beforeAll(async () => {
      app = await Test.createTestingModule({
        imports: [
          { module: GreetingModule, providers: [Greeting] },
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration.withTransport(queue).withMessageTypes(messageTypes)
          })
        ],
        providers: [ChargeCreditCardHandler]
      })
        .setLogger(testLogger() || console)
        .compile()
      await app.init()
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should be handled, since the bus is initialized first', () => {
      expect(app.get(Recorder).by(ChargeCreditCardHandler.name)).toHaveLength(1)
    })
  })

  describe('when the application shuts down while a handler takes longer than the broker is given', () => {
    const events: string[] = []
    let app: TestingModule

    /**
     * A provider of a feature module that says goodbye before the application ends
     */
    class Farewell implements BeforeApplicationShutdown {
      async beforeApplicationShutdown(): Promise<void> {
        await app.get(BusInstance).send(new ChargeCreditCard('farewell', 10))
        events.push('sent')
      }
    }
    class FarewellModule {}

    let finish: () => void = () => undefined

    beforeAll(async () => {
      let handling: () => void = () => undefined
      const handlerStarted = new Promise<void>(resolve => (handling = resolve))
      const finished = new Promise<void>(resolve => (finish = resolve))
      app = await startApp({
        imports: [
          { module: FarewellModule, providers: [Farewell] },
          BusModule.forRoot({
            configure: configuration =>
              configuration
                .withTransport(new ProvisionedQueue(events))
                .withMessageTypes(messageTypes)
                .withHandler(
                  handlerFor(ChargeCreditCard, async () => {
                    handling()
                    await finished
                    events.push('handled')
                  })
                )
          })
        ]
      })
      await app.get(BusInstance).send(new ChargeCreditCard('order-1', 10))
      await handlerStarted
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    })

    afterAll(() => jest.useRealTimers())

    it('should wait for it, and only dispose the bus after the other modules have shut down', async () => {
      const closing = app.close()
      await jest.advanceTimersByTimeAsync(100_000)
      expect(events).toEqual(['start', 'stop'])
      finish()
      await jest.advanceTimersByTimeAsync(1_000)
      await closing
      expect(events).toEqual(['start', 'stop', 'handled', 'sent', 'dispose'])
    })
  })

  describe('when the application shuts down while the broker does not answer', () => {
    const limitMs = 25_000

    /**
     * A queue whose broker never answers that a message was deleted
     */
    class FrozenQueue extends ProvisionedQueue {
      async deleteMessage(): Promise<void> {
        this.calls.push('delete')
        return new Promise(() => undefined)
      }
    }
    const queue = new FrozenQueue()
    let app: TestingModule

    beforeAll(async () => {
      app = await startApp({
        imports: [
          BusModule.forRoot({
            configure: configuration =>
              configuration
                .withTransport(queue)
                .withMessageTypes(messageTypes)
                .withHandler(handlerFor(ChargeCreditCard, () => undefined))
          })
        ]
      })
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    })

    afterAll(() => jest.useRealTimers())

    it('should stop waiting for the bus to stop, and dispose it', async () => {
      await app.get(BusInstance).send(new ChargeCreditCard('order-1', 10))
      while (!queue.calls.includes('delete')) {
        await new Promise(resolve => setImmediate(resolve))
      }
      let isClosed = false
      const closing = app.close().then(() => (isClosed = true))
      await jest.advanceTimersByTimeAsync(2 * limitMs - 1)
      expect(isClosed).toEqual(false)
      await jest.advanceTimersByTimeAsync(1)
      await closing
      expect(queue.calls).toEqual(['start', 'delete', 'stop', 'dispose'])
    })
  })

  describe('when configure() returns a configuration it was not given', () => {
    const logger = new RecordingLogger()
    let app: TestingModule

    beforeAll(async () => {
      app = await Test.createTestingModule({
        imports: [
          BusModule.forRoot({
            configure: () =>
              Bus.configure()
                .withLogger(() => Mock.ofType<Logger>().object)
                .withInterruptSignals([])
          })
        ]
      })
        .setLogger(logger)
        .compile()
      await app.init()
    })

    afterAll(async () => app.close())

    it('should warn that the logger and shutdown handling of Nest are lost', () => {
      expect(logger.calls).toContainEqual([
        'warn',
        expect.stringContaining("isn't the one BusModule gave its factory"),
        { bus: 'default' },
        '@node-ts/bus-nestjs:bus-module'
      ])
    })
  })

  describe('when the bus is configured by forRootAsync() with injected providers', () => {
    const QUEUE = 'QUEUE'
    const queue = new InMemoryQueue()
    let app: TestingModule
    let recorder: Recorder

    beforeAll(async () => {
      class QueueModule {}
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRootAsync({
            imports: [
              {
                module: QueueModule,
                providers: [{ provide: QUEUE, useValue: queue }],
                exports: [QUEUE]
              }
            ],
            inject: [QUEUE],
            useFactory: (configuration, injectedQueue: InMemoryQueue) =>
              configuration
                .withTransport(injectedQueue)
                .withMessageTypes(messageTypes)
          })
        ],
        providers: [ChargeCreditCardHandler]
      })
      recorder = app.get(Recorder)
      await app.get(BusInstance).send(new ChargeCreditCard('order-1', 10))
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should run the bus on what the factory was given', () => {
      expect(recorder.by(ChargeCreditCardHandler.name)).toHaveLength(1)
    })
  })

  describe('when the lifecycle is manual', () => {
    const queue = new ProvisionedQueue()
    let app: TestingModule
    let bus: BusInstance
    let stateAfterBootstrap: BusState

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            lifecycle: 'manual',
            configure: configuration =>
              configuration.withTransport(queue).withMessageTypes(messageTypes)
          })
        ],
        providers: [ChargeCreditCardHandler]
      })
      bus = app.get(BusInstance)
      stateAfterBootstrap = bus.state
      await bus.initialize()
      await bus.start()
      await app.close()
    })

    it('should leave initializing and starting the bus to the application', () => {
      expect(stateAfterBootstrap).toEqual(BusState.Stopped)
    })

    it('should still stop and dispose it when the application shuts down', () => {
      expect(queue.calls).toEqual(['start', 'stop', 'dispose'])
    })
  })

  describe('when the bus is send-only', () => {
    const queue = new ProvisionedQueue()
    let app: TestingModule
    let bus: BusInstance
    let sent: Promise<void>

    beforeAll(async () => {
      app = await startApp({
        imports: [
          BusModule.forRoot({
            configure: configuration =>
              configuration.withTransport(queue).asSendOnly()
          })
        ]
      })
      bus = app.get(BusInstance)
      sent = bus.send(new ChargeCreditCard('order-1', 10))
      await sent
    })

    afterAll(async () => app.close())

    it('should initialize it without starting it', async () => {
      expect(queue.calls).toEqual([])
      expect(bus.state).toEqual(BusState.Stopped)
    })

    it('should send', async () => {
      await expect(sent).resolves.toBeUndefined()
    })
  })

  describe('when a testing module overrides a dependency of a handler', () => {
    const queue = new InMemoryQueue()
    const fake = new Recorder()
    let app: TestingModule

    beforeAll(async () => {
      app = await Test.createTestingModule({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration.withTransport(queue).withMessageTypes(messageTypes)
          })
        ],
        providers: [ChargeCreditCardHandler]
      })
        .overrideProvider(Recorder)
        .useValue(fake)
        .setLogger(testLogger() || console)
        .compile()
      await app.init()
      await app.get(BusInstance).send(new ChargeCreditCard('order-1', 10))
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should give the handler the override', () => {
      expect(fake.by(ChargeCreditCardHandler.name)).toHaveLength(1)
    })
  })

  describe('when a request-scoped class workflow reads REQUEST in its constructor', () => {
    const queue = new InMemoryQueue()
    let app: TestingModule
    let recorder: Recorder

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration.withTransport(queue).withMessageTypes(messageTypes)
          }),
          BusModule.forFeature({ workflows: [RequestScopedWorkflow] })
        ],
        providers: [RequestScopedWorkflow]
      })
      recorder = app.get(Recorder)
      await app.get(BusInstance).publish(new OrderPlaced('order-1'))
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should create the workflow with the message it handles as the request', () => {
      const [started] = recorder.by(RequestScopedWorkflow.name)
      expect(started.detail).toEqual('order-1')
    })
  })

  describe('when an application has several buses', () => {
    const defaultQueue = new InMemoryQueue()
    const billingQueue = new InMemoryQueue()
    let app: TestingModule
    let recorder: Recorder
    let billingService: BillingService

    class BillingService {
      constructor(readonly bus: BusInstance) {}
    }
    Injectable()(BillingService)
    InjectBus('billing')(BillingService, undefined, 0)

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration =>
              configuration
                .withTransport(defaultQueue)
                .withMessageTypes(messageTypes)
          }),
          BusModule.forRoot({
            name: 'billing',
            configure: configuration =>
              configuration
                .withTransport(billingQueue)
                .withMessageTypes(messageTypes)
          })
        ],
        providers: [ChargeCreditCardHandler, BillingHandler, BillingService]
      })
      recorder = app.get(Recorder)
      billingService = app.get(BillingService)

      await app.get(BusInstance).send(new ChargeCreditCard('order-1', 10))
      await billingService.bus.send(new ChargeCreditCard('order-2', 20))
      await Promise.all([defaultQueue.idle(), billingQueue.idle()])
    })

    afterAll(async () => app.close())

    it('should inject a named bus with @InjectBus()', () => {
      expect(billingService.bus).toBe(app.get(getBusToken('billing')))
      expect(billingService.bus).not.toBe(app.get(BusInstance))
    })

    it('should register each handler with its own bus', () => {
      expect(
        recorder.by(ChargeCreditCardHandler.name).map(({ message }) => message)
      ).toEqual([expect.objectContaining({ orderId: 'order-1' })])
      expect(
        recorder.by(BillingHandler.name).map(({ message }) => message)
      ).toEqual([expect.objectContaining({ orderId: 'order-2' })])
    })
  })

  describe('when the messages only have JSON fields, and the bus has no message types', () => {
    const queue = new InMemoryQueue()
    let app: TestingModule
    let recorder: Recorder

    beforeAll(async () => {
      app = await startApp({
        imports: [
          recorderModule(),
          BusModule.forRoot({
            configure: configuration => configuration.withTransport(queue)
          })
        ],
        providers: [ChargeCreditCardHandler]
      })
      recorder = app.get(Recorder)
      await app.get(BusInstance).send(new ChargeCreditCard('order-1', 10))
      await queue.idle()
    })

    afterAll(async () => app.close())

    it('should handle them', () => {
      expect(
        recorder.by(ChargeCreditCardHandler.name).map(({ message }) => message)
      ).toEqual([new ChargeCreditCard('order-1', 10)])
    })
  })

  describe('when the application fails to start', () => {
    const startFails = async (
      metadata: Parameters<typeof Test.createTestingModule>[0]
    ): Promise<unknown> => {
      const app = await Test.createTestingModule(metadata)
        .setLogger(testLogger() || console)
        .compile()
      try {
        await app.init()
      } catch (error) {
        // Closing an application that failed to initialize rethrows the error, and nothing was built to dispose
        return error
      }
      await app.close()
      throw new Error('Expected the application to fail to start')
    }

    const forRoot = (name?: string) =>
      BusModule.forRoot({
        name,
        configure: configuration =>
          configuration
            .withTransport(new InMemoryQueue())
            .withMessageTypes(messageTypes)
      })

    describe('and handlers are registered with a bus that is not registered', () => {
      let error: unknown

      beforeAll(async () => {
        error = await startFails({
          imports: [
            recorderModule(),
            forRoot(),
            BusModule.forFeature({
              bus: 'reporting',
              handlers: [OrderPlacedHandler]
            })
          ],
          providers: [BillingHandler]
        })
      })

      it('should throw BusNotRegistered, naming the bus and what registered with it', () => {
        expect(error).toBeInstanceOf(BusNotRegistered)
        const busNotRegistered = error as BusNotRegistered
        expect(['reporting', 'billing']).toContain(busNotRegistered.busName)
        expect(busNotRegistered.help).toContain('BusModule.forRoot')
      })
    })

    describe('and two buses have the same name', () => {
      let error: unknown

      beforeAll(async () => {
        error = await startFails({ imports: [forRoot(), forRoot()] })
      })

      it('should throw BusAlreadyRegistered', () => {
        expect(error).toBeInstanceOf(BusAlreadyRegistered)
        expect((error as BusAlreadyRegistered).busName).toEqual('default')
      })
    })

    describe('and forFeatureAsync() injects a request-scoped provider', () => {
      let error: unknown

      beforeAll(async () => {
        class ScopeModule {}
        error = await startFails({
          imports: [
            forRoot(),
            BusModule.forFeatureAsync({
              imports: [
                {
                  module: ScopeModule,
                  providers: [
                    {
                      provide: 'SCOPED',
                      scope: Scope.REQUEST,
                      useFactory: () => 'scoped'
                    }
                  ],
                  exports: ['SCOPED']
                }
              ],
              inject: ['SCOPED'],
              useFactory: () => ({ handlers: [] })
            })
          ]
        })
      })

      it('should throw BusFeatureNotStatic', () => {
        expect(error).toBeInstanceOf(BusFeatureNotStatic)
      })
    })

    describe('and a class registered with forFeature() is not a provider', () => {
      let error: unknown

      beforeAll(async () => {
        error = await startFails({
          imports: [
            recorderModule(),
            forRoot(),
            BusModule.forFeature({ handlers: [OrderPlacedHandler] })
          ]
        })
      })

      it('should throw BusClassNotProvided, naming the class and saying to add it to providers', () => {
        expect(error).toBeInstanceOf(BusClassNotProvided)
        const notProvided = error as BusClassNotProvided
        expect(notProvided.className).toEqual(OrderPlacedHandler.name)
        expect(notProvided.help).toContain('providers')
      })

      it("should keep Nest's error as its cause", () => {
        const { cause } = error as BusClassNotProvided
        expect(cause).toBeInstanceOf(Error)
        expect((cause as Error).message).toContain(OrderPlacedHandler.name)
      })
    })

    describe.each([
      [
        'registered with forFeature()',
        [BusModule.forFeature({ handlers: [ArrowPropertyHandler] })],
        ArrowPropertyHandler
      ],
      [
        'declared with handlerFor()',
        [
          BusModule.forFeature({
            handlers: [handlerFor(ChargeCreditCard, ArrowPropertyHandler)]
          })
        ],
        ArrowPropertyHandler
      ],
      ['decorated with @BusHandler()', [], DecoratedArrowPropertyHandler]
    ])(
      'and the handle of a class handler %s is an arrow function property',
      (_, features, handler) => {
        let error: unknown

        beforeAll(async () => {
          error = await startFails({
            imports: [forRoot(), ...features],
            providers: [handler]
          })
        })

        it('should throw HandlerNotRecognized, naming the class', () => {
          expect(error).toBeInstanceOf(HandlerNotRecognized)
          expect((error as HandlerNotRecognized).message).toContain(
            handler.name
          )
        })
      }
    )

    describe.each([
      [
        'forFeature()',
        BusModule.forFeature({
          generatedTypes: true,
          handlers: [handlerFor(ChargeCreditCard, async () => undefined)]
        })
      ],
      [
        'forFeatureAsync()',
        BusModule.forFeatureAsync({
          generatedTypes: true,
          useFactory: () => ({
            handlers: [handlerFor(ChargeCreditCard, async () => undefined)]
          })
        })
      ]
    ])(
      'and %s sets generatedTypes, but the bus has no message types',
      (_, feature) => {
        let error: unknown

        beforeAll(async () => {
          error = await startFails({
            imports: [
              BusModule.forRoot({
                configure: configuration =>
                  configuration.withTransport(new InMemoryQueue())
              }),
              feature
            ]
          })
        })

        it('should throw MessageTypesMissing, naming the message', () => {
          expect(error).toBeInstanceOf(MessageTypesMissing)
          expect((error as MessageTypesMissing).message).toContain(
            ChargeCreditCard.NAME
          )
        })
      }
    )

    describe('and a decorated handler sets generatedTypes, but the bus has no message types', () => {
      let error: unknown

      beforeAll(async () => {
        class GeneratedTypesHandler implements Handler<ChargeCreditCard> {
          get messageType() {
            return ChargeCreditCard
          }

          async handle(): Promise<void> {
            // Never reached, the bus doesn't start
          }
        }
        BusHandler({ generatedTypes: true })(GeneratedTypesHandler)
        error = await startFails({
          imports: [
            BusModule.forRoot({
              configure: configuration =>
                configuration.withTransport(new InMemoryQueue())
            })
          ],
          providers: [GeneratedTypesHandler]
        })
      })

      it('should throw MessageTypesMissing, naming the message', () => {
        expect(error).toBeInstanceOf(MessageTypesMissing)
        expect((error as MessageTypesMissing).message).toContain(
          ChargeCreditCard.NAME
        )
      })
    })

    describe('and the transport fails to initialize', () => {
      const transportError = new Error('Connection refused')
      const queue = new ProvisionedQueue([], transportError)
      let error: unknown

      beforeAll(async () => {
        error = await startFails({
          imports: [
            BusModule.forRoot({
              configure: configuration =>
                configuration
                  .withTransport(queue)
                  .withMessageTypes(messageTypes)
            })
          ]
        })
      })

      it('should rethrow the error', () => {
        expect(error).toBe(transportError)
      })

      it('should dispose the bus', () => {
        expect(queue.calls).toEqual(['dispose'])
      })
    })

    describe('and a class handler declared with handlerFor() is not a provider', () => {
      let error: unknown

      beforeAll(async () => {
        error = await startFails({
          imports: [
            forRoot(),
            BusModule.forFeatureAsync({
              useFactory: () => ({
                handlers: [handlerFor(ChargeCreditCard, UnprovidedHandler)]
              })
            })
          ]
        })
      })

      it('should throw BusClassNotProvided, naming the class', () => {
        expect(error).toBeInstanceOf(BusClassNotProvided)
        expect((error as BusClassNotProvided).className).toEqual(
          UnprovidedHandler.name
        )
      })
    })

    describe('and classes added in configure() are not providers', () => {
      const queue = new ProvisionedQueue([])
      let error: unknown

      beforeAll(async () => {
        error = await startFails({
          imports: [
            BusModule.forRoot({
              configure: configuration =>
                configuration
                  .withTransport(queue)
                  .withMessageTypes(messageTypes)
                  .withHandler(UnprovidedHandler)
                  .withWorkflow(FulfilmentWorkflow)
            })
          ]
        })
      })

      it('should throw ContainerRegistrationsMissing, naming them and saying to make them providers', () => {
        expect(error).toBeInstanceOf(ContainerRegistrationsMissing)
        const { classNames, help } = error as ContainerRegistrationsMissing
        expect(classNames).toEqual([
          UnprovidedHandler.name,
          FulfilmentWorkflow.name
        ])
        expect(help).toContain('providers')
      })

      it('should dispose the bus without starting it', () => {
        expect(queue.calls).toEqual(['dispose'])
      })
    })
  })

  describe('when a provider uses the bus before it is built', () => {
    let error: unknown

    beforeAll(async () => {
      try {
        await Test.createTestingModule({
          imports: [
            BusModule.forRoot({ configure: configuration => configuration })
          ],
          providers: [
            {
              provide: 'EAGER',
              inject: [BusInstance],
              useFactory: (bus: BusInstance) => bus.state
            }
          ]
        })
          .setLogger(testLogger() || console)
          .compile()
      } catch (e) {
        error = e
      }
    })

    it('should throw BusNotBuilt, naming what was used', () => {
      expect(error).toBeInstanceOf(BusNotBuilt)
      expect((error as BusNotBuilt).member).toEqual('state')
    })
  })
})
