import { EventEmitter, on } from 'node:events'
import { Mock } from 'typemoq'
import { HandlerContext, handlerFor } from '../handler'
import { Logger } from '../logger'
import { BusMiddleware, MiddlewareRunNotCalled } from '../middleware'
import { createMessageFailure, deadLetter, retry } from '../recoverability'
import {
  RecordingLogger,
  TestCommand,
  TestCommand2,
  TestEvent,
  TestEvent2,
  testMessageTypes
} from '../test'
import {
  InMemoryMessage,
  InMemoryQueue,
  TransportInitializationOptions,
  TransportMessage
} from '../transport'
import { sleep } from '../util'
import {
  MessageOutcome,
  SettledMessage,
  WideEvent,
  WideEventReporter,
  WideEventsOptions
} from '../wide-events'
import { defineWorkflow, InMemoryPersistence } from '../workflow'
import { TestWorkflowState } from '../workflow/test/test-workflow-state'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'
import { BusState } from './bus-state'

const LEASE_MS = 60

const never = async () => new Promise<void>(() => undefined)

/**
 * An in-memory queue that behaves like a broker's: it keeps messages with no handler, and `broken` ways to settle a message
 * throw
 */
class BrokerQueue extends InMemoryQueue {
  broken: ('deleteMessage' | 'returnMessage' | 'fail' | 'publish')[] = []

  async initialize(options: TransportInitializationOptions): Promise<void> {
    await super.initialize({
      ...options,
      handledMessageNames: [
        TestCommand.NAME,
        TestCommand2.NAME,
        TestEvent.NAME,
        TestEvent2.NAME
      ]
    })
  }

  async deleteMessage(
    ...args: Parameters<InMemoryQueue['deleteMessage']>
  ): Promise<void> {
    this.assertWorks('deleteMessage')
    await super.deleteMessage(...args)
  }

  async returnMessage(
    ...args: Parameters<InMemoryQueue['returnMessage']>
  ): Promise<void> {
    this.assertWorks('returnMessage')
    await super.returnMessage(...args)
  }

  async fail(...args: Parameters<InMemoryQueue['fail']>): Promise<void> {
    this.assertWorks('fail')
    await super.fail(...args)
  }

  async publish(...args: Parameters<InMemoryQueue['publish']>): Promise<void> {
    if (args[0].$name === TestEvent2.NAME) {
      this.assertWorks('publish')
    }
    await super.publish(...args)
  }

  private assertWorks(method: BrokerQueue['broken'][number]): void {
    if (this.broken.includes(method)) {
      throw new Error(`${method} is down`)
    }
  }
}

/**
 * Collects what's reported, and waits until there's enough of it
 */
class Reports<T> {
  readonly all: T[] = []
  private readonly emitter = new EventEmitter()

  readonly add = (report: T): void => {
    this.all.push(report)
    this.emitter.emit('added')
  }

  async waitFor(count: number): Promise<T[]> {
    if (this.all.length < count) {
      for await (const _ of on(this.emitter, 'added')) {
        if (this.all.length >= count) {
          break
        }
      }
    }
    return this.all
  }
}

describe('BusInstance', () => {
  let queue: BrokerQueue
  let events: Reports<WideEvent>
  let bus: BusInstance

  const configureBus = (
    configure: (configuration: BusConfiguration) => BusConfiguration,
    options?: WideEventsOptions
  ): BusConfiguration => {
    events = new Reports()
    return configure(
      Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withInterruptSignals([])
        .withTransport(queue)
        .withWideEvents(events.add, options)
    )
  }

  const start = async (
    configure: (configuration: BusConfiguration) => BusConfiguration,
    options?: WideEventsOptions
  ): Promise<void> => {
    bus = configureBus(configure, options).build()
    await bus.initialize()
    await bus.start()
  }

  const handleWith =
    (
      handle: (ctx: HandlerContext) => unknown,
      configure = (configuration: BusConfiguration) => configuration
    ) =>
    (configuration: BusConfiguration) =>
      configure(configuration).withHandler(
        handlerFor(
          TestCommand,
          async function placeOrder(_message, _attributes, ctx) {
            await handle(ctx)
          }
        )
      )

  /**
   * Waits for a number of events, and disposes the bus to be sure that there are no more
   */
  const eventsOnceDisposed = async (count = 1): Promise<WideEvent[]> => {
    await events.waitFor(count)
    await bus.dispose()
    expect(events.all).toHaveLength(count)
    return events.all
  }

  beforeEach(() => {
    queue = new BrokerQueue({ receiveTimeoutMs: 50 })
  })

  afterEach(async () => bus.dispose())

  describe('when a message is handled', () => {
    let event: WideEvent

    beforeEach(async () => {
      await start(
        handleWith(async ctx => {
          ctx.addTelemetryFields?.({ customerId: 'c-1', total: 12 })
          await ctx.publish(new TestEvent(), { messageId: 'event-id' })
          await sleep(5)
        })
      )
      await bus.send(new TestCommand(), {
        messageId: 'command-id',
        correlationId: 'correlation-id',
        sentAt: new Date(Date.now() - 1_000).toISOString(),
        attributes: { secret: 'attribute-value' },
        stickyAttributes: { sticky: 'sticky-value' },
        replyTo: 'return-address'
      })
      event = (await events.waitFor(1))[0]
    })

    it('should report all that is known about it, and nothing else', () => {
      expect(event).toEqual({
        outcome: 'handled',
        messageName: TestCommand.NAME,
        messageId: 'command-id',
        correlationId: 'correlation-id',
        endpoint: 'in-memory',
        handlers: ['placeOrder'],
        attempt: 1,
        receivedAt: expect.stringMatching(/^\d{4}-.+Z$/),
        queueTimeMs: expect.any(Number),
        durationMs: expect.any(Number),
        sent: [
          {
            kind: 'publish',
            messageName: TestEvent.NAME,
            messageId: 'event-id'
          }
        ],
        sentCount: 1,
        fields: { customerId: 'c-1', total: 12 },
        sampleRate: 1
      })
      expect(event.queueTimeMs).toBeGreaterThanOrEqual(1_000)
      expect(event.durationMs).toBeGreaterThanOrEqual(4)
    })

    it('should hold only what JSON can', () => {
      expect(JSON.parse(JSON.stringify(event))).toEqual(event)
    })
  })

  describe('when a message fails, is retried, and is then dead-lettered', () => {
    it('should report each attempt, with its delay and error', async () => {
      await start(
        handleWith(
          async ctx => {
            ctx.addTelemetryFields?.({ customerId: 'c-1' })
            await ctx.publish(new TestEvent())
            throw new TypeError('No rooms left')
          },
          configuration =>
            configuration.withRecoverability(({ failedAttempts }) =>
              failedAttempts === 1 ? retry(7) : deadLetter()
            )
        )
      )
      await bus.send(new TestCommand())
      const [first, second] = await eventsOnceDisposed(2)
      const error = { name: 'TypeError', message: 'No rooms left' }
      expect(first).toMatchObject({
        outcome: MessageOutcome.Retried,
        attempt: 1,
        retryDelayMs: 7,
        error,
        fields: { customerId: 'c-1' },
        sent: [],
        sentCount: 0
      })
      expect(first.error).toEqual(error)
      expect(second).toMatchObject({
        outcome: MessageOutcome.DeadLettered,
        attempt: 2,
        error
      })
      expect(second).not.toHaveProperty('retryDelayMs')
    })
  })

  describe('when a handler fails or returns the message', () => {
    it.each([
      ['failMessage', MessageOutcome.DeadLettered, 'FailMessageRequested'],
      ['returnMessage', MessageOutcome.Retried, 'ReturnMessageRequested']
    ] as const)('should report %s() as %s', async (method, outcome, name) => {
      let calls = 0
      await start(
        handleWith(
          async ctx => {
            if (++calls === 1) {
              await ctx[method]()
            }
          },
          configuration => configuration.withRecoverability(() => retry(10_000))
        )
      )
      await bus.send(new TestCommand())
      const [event] = await eventsOnceDisposed()
      expect(event).toMatchObject({ outcome, error: { name } })
    })
  })

  describe('when a message has no handler', () => {
    it('should report that it is retried, with no handlers', async () => {
      await start(
        handleWith(
          () => undefined,
          configuration => configuration.withRecoverability(() => retry(10_000))
        )
      )
      await bus.send(new TestCommand2())
      const [event] = await eventsOnceDisposed()
      expect(event).toMatchObject({
        outcome: MessageOutcome.Retried,
        messageName: TestCommand2.NAME,
        handlers: [],
        error: { name: 'HandlerNotRegistered' }
      })
    })
  })

  describe('when middleware skips a message', () => {
    it('should report it as handled by no handler, with the fields and sends of the middleware', async () => {
      await start(
        handleWith(
          () => undefined,
          configuration =>
            configuration.withMiddleware({
              incoming: async ctx => {
                ctx.addTelemetryFields?.({ skipped: true })
                await ctx.publish(new TestEvent())
              }
            })
        )
      )
      await bus.send(new TestCommand())
      const [event] = await events.waitFor(1)
      expect(event).toMatchObject({
        outcome: MessageOutcome.Handled,
        handlers: [],
        fields: { skipped: true },
        sentCount: 1
      })
    })
  })

  describe('when a message cannot be settled', () => {
    it('should report why, for one that was handled', async () => {
      await start(handleWith(() => undefined))
      queue.broken = ['deleteMessage']
      await bus.send(new TestCommand())
      const [event] = await eventsOnceDisposed()
      expect(event).toMatchObject({
        outcome: MessageOutcome.SettlementFailed,
        settlementError: { name: 'Error', message: 'deleteMessage is down' }
      })
      expect(event).not.toHaveProperty('error')
    })

    it.each([
      ['returnMessage', retry(0)],
      ['fail', deadLetter()]
    ] as const)(
      'should report both errors for one that failed, when %s() does too',
      async (method, action) => {
        await start(
          handleWith(
            () => {
              throw new Error('No rooms left')
            },
            configuration => configuration.withRecoverability(() => action)
          )
        )
        queue.broken = [method]
        await bus.send(new TestCommand())
        const [event] = await eventsOnceDisposed()
        expect(event).toMatchObject({
          outcome: MessageOutcome.SettlementFailed,
          error: { message: 'No rooms left' },
          settlementError: { message: `${method} is down` }
        })
      }
    )
  })

  describe('when the transport cannot read a message', () => {
    /**
     * Dead-letters every message as unreadable, as a broker's transport does
     */
    class UnreadableQueue extends BrokerQueue {
      private reportUnreadableMessage: TransportInitializationOptions['reportUnreadableMessage']

      async initialize(options: TransportInitializationOptions): Promise<void> {
        await super.initialize(options)
        this.reportUnreadableMessage = options.reportUnreadableMessage
      }

      async readNextMessage(): Promise<
        TransportMessage<InMemoryMessage> | undefined
      > {
        const message = await super.readNextMessage()
        if (message) {
          const failure = createMessageFailure(new SyntaxError('Not JSON'), {
            failedAttempts: 1,
            endpoint: this.endpointName,
            messageId: message.attributes.messageId
          })
          const deadLettered = this.fail(message, failure)
          this.reportUnreadableMessage?.(failure, deadLettered)
          await deadLettered
        }
        return undefined
      }
    }

    beforeEach(async () => {
      queue = new UnreadableQueue({ receiveTimeoutMs: 50 })
      await start(handleWith(() => undefined))
    })

    it('should report that it is dead-lettered, without a name', async () => {
      await bus.send(new TestCommand(), { messageId: 'unreadable-id' })
      const [event] = await eventsOnceDisposed()
      expect(event).toEqual({
        outcome: MessageOutcome.DeadLettered,
        messageId: 'unreadable-id',
        endpoint: 'in-memory',
        handlers: [],
        attempt: 1,
        receivedAt: expect.any(String),
        durationMs: expect.any(Number),
        error: { name: 'SyntaxError', message: 'Not JSON' },
        sent: [],
        sentCount: 0,
        fields: {},
        sampleRate: 1
      })
    })

    it('should report that it could not be dead-lettered', async () => {
      queue.broken = ['fail']
      await bus.send(new TestCommand())
      const [event] = await eventsOnceDisposed()
      expect(event).toMatchObject({
        outcome: MessageOutcome.SettlementFailed,
        error: { name: 'SyntaxError' },
        settlementError: { message: 'fail is down' }
      })
    })
  })

  describe('when a message comes from a receiver', () => {
    const receive = async (
      message: Partial<TransportMessage<unknown>>,
      handle: () => void = () => undefined
    ) => {
      bus = configureBus(
        handleWith(handle, configuration =>
          configuration
            .withRecoverability(() => retry(5))
            .withReceiver({
              receive: async () => ({
                id: undefined,
                domainMessage: new TestCommand(),
                attributes: { attributes: {}, stickyAttributes: {} },
                raw: {},
                failedAttempts: 2,
                abandonedDeliveries: 3,
                ...message
              })
            })
        )
      ).build()
      await bus.initialize()
      await bus.receive({}).catch(() => undefined)
      return eventsOnceDisposed()
    }

    it('should report it by the time receive() resolves', async () => {
      expect(await receive({})).toMatchObject([
        { outcome: 'handled', attempt: 3, abandonedDeliveries: 3 }
      ])
    })

    it('should report one that its host retries', async () => {
      const [event] = await receive({}, () => {
        throw new Error('No rooms left')
      })
      expect(event).toMatchObject({
        outcome: 'retried',
        retryDelayMs: 5,
        error: { message: 'No rooms left' }
      })
    })

    it('should report one that cannot be read, without its placeholder name', async () => {
      const [event] = await receive({ readError: new Error('Not a record') })
      expect(event).toMatchObject({
        outcome: 'retried',
        handlers: [],
        error: { message: 'Not a record' }
      })
      expect(event).not.toHaveProperty('messageName')
    })

    it('should leave out what a sender outside the bus set to anything but text', async () => {
      const [event] = await receive({
        attributes: {
          messageId: { a: 1 },
          correlationId: 5,
          sentAt: { toString: () => 'x' },
          attributes: {},
          stickyAttributes: {}
        } as unknown as TransportMessage<unknown>['attributes']
      })
      expect(event).not.toHaveProperty('messageId')
      expect(event).not.toHaveProperty('correlationId')
      expect(event).not.toHaveProperty('queueTimeMs')
    })
  })

  describe('with withOutbox()', () => {
    const withOutbox = (configuration: BusConfiguration) =>
      configuration
        .withPersistence(new InMemoryPersistence())
        .withOutbox()
        .withRecoverability(() => deadLetter())

    it('should report a message that the inbox skips as a duplicate', async () => {
      await start(handleWith(() => undefined, withOutbox))
      await bus.send(new TestCommand(), { messageId: 'same-id' })
      await bus.send(new TestCommand(), { messageId: 'same-id' })
      const [first, second] = await eventsOnceDisposed(2)
      expect(first).toMatchObject({ outcome: MessageOutcome.Handled })
      expect(second).toMatchObject({
        outcome: MessageOutcome.Duplicate,
        handlers: []
      })
    })

    it('should list the messages that were committed, even if sending one then fails', async () => {
      await start(
        handleWith(async ctx => {
          await ctx.publish(new TestEvent2())
        }, withOutbox)
      )
      queue.broken = ['publish']
      await bus.send(new TestCommand())
      const [event] = await events.waitFor(1)
      expect(event).toMatchObject({
        outcome: MessageOutcome.Handled,
        sent: [{ messageName: TestEvent2.NAME }]
      })
    })

    it('should list none for an attempt that is rolled back', async () => {
      await start(
        handleWith(async ctx => {
          await ctx.publish(new TestEvent())
          throw new Error('No rooms left')
        }, withOutbox)
      )
      await bus.send(new TestCommand())
      expect(await eventsOnceDisposed()).toMatchObject([
        { outcome: MessageOutcome.DeadLettered, sent: [], sentCount: 0 }
      ])
    })
  })

  describe('when some messages of a handler are sent before one is refused', () => {
    it('should list those that were sent', async () => {
      await start(
        handleWith(
          async ctx => {
            await ctx.publish(new TestEvent())
            await ctx.publish(new TestEvent2())
          },
          configuration => configuration.withRecoverability(() => deadLetter())
        )
      )
      queue.broken = ['publish']
      await bus.send(new TestCommand())
      const [event] = await events.waitFor(1)
      expect(event).toMatchObject({
        outcome: MessageOutcome.DeadLettered,
        error: { message: 'publish is down' },
        sent: [{ messageName: TestEvent.NAME }],
        sentCount: 1
      })
    })
  })

  describe('when a handler sends many messages', () => {
    it('should list the first 20, and count them all', async () => {
      await start(
        handleWith(async ctx => {
          for (let index = 0; index < 25; index++) {
            await ctx.publish(new TestEvent(), { messageId: `event-${index}` })
          }
        })
      )
      await bus.send(new TestCommand())
      const [event] = await events.waitFor(1)
      expect(event.sent).toHaveLength(20)
      expect(event.sentCount).toEqual(25)
    })
  })

  describe('when outgoing middleware changes a message after it was sent', () => {
    it.each([
      ['replaces', { messageId: 'changed-id' }],
      ['removes', undefined]
    ])(
      'should list it as it was sent, if it %s the attributes',
      async (_name, attributes) => {
        await start(
          handleWith(
            async ctx => ctx.publish(new TestEvent(), { messageId: 'sent-id' }),
            configuration =>
              configuration.withMiddleware({
                outgoing: async (context, next) => {
                  await next()
                  if (context.message.$name === TestEvent.NAME) {
                    // JavaScript can set it to anything
                    context.attributes = attributes as typeof context.attributes
                  }
                }
              })
          )
        )
        await bus.send(new TestCommand())
        const [event] = await events.waitFor(1)
        expect(event).toMatchObject({
          outcome: MessageOutcome.Handled,
          sent: [{ messageName: TestEvent.NAME, messageId: 'sent-id' }]
        })
      }
    )
  })

  describe('when a workflow handles a message', () => {
    it('should report its name, and the fields its handler added', async () => {
      const workflow = defineWorkflow(TestWorkflowState).startedBy(
        TestCommand,
        (_message, _state, ctx) => {
          ctx.addTelemetryFields?.({ step: 'started' })
          return { property1: 'a' }
        }
      )
      await start(configuration => configuration.withWorkflow(workflow))
      await bus.send(new TestCommand())
      expect(await eventsOnceDisposed()).toMatchObject([
        { handlers: [TestWorkflowState.NAME], fields: { step: 'started' } }
      ])
    })
  })

  describe("when a message's lease ends while it's being handled", () => {
    it('should say so, and that the bus settled it', async () => {
      class ExpiringQueue extends BrokerQueue {
        readonly leaseMs = LEASE_MS

        async renewLease(): Promise<boolean> {
          return false
        }
      }
      queue = new ExpiringQueue({ receiveTimeoutMs: 50 })
      await start(handleWith(async () => sleep(2 * LEASE_MS)))
      await bus.send(new TestCommand())
      expect(await eventsOnceDisposed()).toMatchObject([
        { outcome: MessageOutcome.Handled, leaseEnded: true }
      ])
    })
  })

  describe('when the bus shuts down while a message is being handled', () => {
    const TIMEOUT_MS = 200

    /**
     * Can put a message back without counting an attempt, as RabbitMQ and Redis can
     */
    class SetAsideQueue extends BrokerQueue {
      async setAside(
        message: TransportMessage<InMemoryMessage>
      ): Promise<void> {
        await this.deleteMessage(message)
      }
    }

    it.each([
      [
        'counts an attempt',
        BrokerQueue,
        { outcome: 'retried', retryDelayMs: 0 }
      ],
      ['does not count one', SetAsideQueue, { outcome: 'set-aside' }]
    ])(
      'should report one whose handler stops in time, on a transport that %s',
      async (_name, Queue, expected) => {
        queue = new Queue({ receiveTimeoutMs: 50 })
        await start(
          handleWith(
            async ({ signal }) =>
              new Promise((_, reject) =>
                signal!.addEventListener('abort', () => reject(signal!.reason))
              ),
            configuration => configuration.withShutdownTimeout(TIMEOUT_MS)
          )
        )
        await bus.send(new TestCommand())
        await sleep(20)
        await bus.dispose()
        expect(events.all).toHaveLength(1)
        expect(events.all[0]).toMatchObject({
          ...expected,
          shuttingDown: true,
          error: { name: 'BusShuttingDown' }
        })
      }
    )

    it('should report one that it gives up on once, by the time dispose() resolves', async () => {
      const handling = Promise.withResolvers<void>()
      await start(
        handleWith(
          async ctx => {
            ctx.addTelemetryFields?.({ customerId: 'c-1' })
            await handling.promise
          },
          configuration => configuration.withShutdownTimeout(TIMEOUT_MS)
        )
      )
      await bus.send(new TestCommand())
      await sleep(20)
      await bus.dispose()
      expect(events.all).toMatchObject([
        {
          outcome: MessageOutcome.Abandoned,
          shuttingDown: true,
          fields: { customerId: 'c-1' }
        }
      ])
      handling.resolve()
      await sleep(20)
      expect(events.all).toHaveLength(1)
    })
  })

  describe('when only some successes are sampled', () => {
    const isIncluded = (random: number) =>
      jest.spyOn(Math, 'random').mockReturnValue(random)

    afterEach(() => jest.restoreAllMocks())

    const handleBoth = handleWith(
      () => undefined,
      configuration =>
        configuration
          .withRecoverability(() => deadLetter())
          .withHandler(
            handlerFor(TestCommand2, () => {
              throw new Error('No rooms left')
            })
          )
    )

    it('should report those in the sample with its rate, and every failure with a rate of 1', async () => {
      await start(handleBoth, { sampleSuccesses: 0.25 })
      isIncluded(0.24)
      await bus.send(new TestCommand())
      await events.waitFor(1)
      isIncluded(0.25)
      await bus.send(new TestCommand())
      await bus.send(new TestCommand2())
      const reported = await eventsOnceDisposed(2)
      expect(
        reported.map(({ outcome, sampleRate }) => ({ outcome, sampleRate }))
      ).toEqual([
        { outcome: 'handled', sampleRate: 0.25 },
        { outcome: 'dead-lettered', sampleRate: 1 }
      ])
    })

    it('should report no successes with 0, except for those that are slow', async () => {
      let durationMs = 0
      await start(
        handleWith(async () => sleep(durationMs)),
        { sampleSuccesses: 0, slowerThanMs: 40 }
      )
      isIncluded(0)
      await bus.send(new TestCommand(), { messageId: 'fast' })
      await queue.idle()
      durationMs = 60
      await bus.send(new TestCommand(), { messageId: 'slow' })
      expect(await eventsOnceDisposed()).toMatchObject([
        { messageId: 'slow', sampleRate: 1 }
      ])
    })
  })

  describe('when the function that events are given to fails', () => {
    const failingReporters: [string, WideEventReporter][] = [
      [
        'throws',
        () => {
          throw new Error('Logger is down')
        }
      ],
      ['rejects', async () => Promise.reject(new Error('Logger is down'))]
    ]

    it.each(failingReporters)(
      'should handle messages as usual if it %s, and log that once',
      async (_name, report) => {
        const logger = new RecordingLogger()
        let handled = 0
        await start(
          handleWith(
            () => handled++,
            configuration =>
              configuration.withLogger(logger.factory).withWideEvents(report)
          )
        )
        await bus.send(new TestCommand())
        await bus.send(new TestCommand())
        await queue.idle()
        await bus.dispose()
        expect(handled).toEqual(2)
        expect(queue.deadLetterQueueDepth).toEqual(0)
        const logs = logger.holding('The function given to withWideEvents()')
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatch(/^error/)
        expect(logs[0]).toContain('Logger is down')
      }
    )

    it('should not wait for a promise that never settles', async () => {
      let handled = 0
      await start(
        handleWith(
          () => handled++,
          configuration => configuration.withWideEvents(never)
        )
      )
      await bus.send(new TestCommand())
      await bus.send(new TestCommand())
      await queue.idle()
      await bus.dispose()
      expect(handled).toEqual(2)
    })
  })

  describe('when middleware asks how a message was settled', () => {
    it('should tell it with the same facts, on a bus without wide events', async () => {
      const settled = new Reports<SettledMessage>()
      bus = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withInterruptSignals([])
        .withTransport(queue)
        .withRecoverability(() => deadLetter())
        .withMiddleware({
          incoming: async (context, next) => {
            context.onSettled?.(settled.add)
            await next()
          }
        })
        .withHandler(
          handlerFor(TestCommand, async (_message, _attributes, ctx) => {
            ctx.addTelemetryFields?.({ customerId: 'c-1' })
            throw new Error('No rooms left')
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      const [message] = await settled.waitFor(1)
      await bus.dispose()
      expect(settled.all).toHaveLength(1)
      expect(message).toMatchObject({
        outcome: MessageOutcome.DeadLettered,
        error: { message: 'No rooms left' },
        fields: { customerId: 'c-1' }
      })
      expect(message).not.toHaveProperty('sampleRate')
    })

    it('should tell handler middleware too', async () => {
      const settled = new Reports<SettledMessage>()
      await start(
        handleWith(
          () => undefined,
          configuration =>
            configuration.withMiddleware({
              handler: async (context, next) => {
                context.onSettled?.(settled.add)
                await next()
              }
            })
        )
      )
      await bus.send(new TestCommand())
      await eventsOnceDisposed()
      expect(settled.all).toMatchObject([
        { outcome: MessageOutcome.Handled, handlers: ['placeOrder'] }
      ])
    })

    it('should not call a function that is given once the message is settled', async () => {
      const listener = jest.fn()
      let askLate: () => void = () => undefined
      await start(
        handleWith(
          () => undefined,
          configuration =>
            configuration.withMiddleware({
              incoming: async (context, next) => {
                askLate = () => context.onSettled?.(listener)
                await next()
              }
            })
        )
      )
      await bus.send(new TestCommand())
      await eventsOnceDisposed()
      askLate()
      expect(listener).not.toHaveBeenCalled()
    })
  })

  describe('when middleware has a background hook', () => {
    it('should run what start() leaves running inside of it, and nothing else', async () => {
      const { AsyncLocalStorage } = await import('node:async_hooks')
      const startup = new AsyncLocalStorage<string>()
      const own = new AsyncLocalStorage<string>()
      let seen: (string | undefined)[] = []
      const configuration = configureBus(
        handleWith(
          ctx => {
            seen = [startup.getStore(), own.getStore(), ctx.correlationId]
          },
          c => c.withMiddleware({ background: run => startup.exit(run) })
        )
      )
      bus = configuration.build()
      await startup.run('startup', async () =>
        own.run('own', async () => {
          await bus.initialize()
          await bus.start()
          await bus.send(new TestCommand(), { correlationId: 'correlation-id' })
        })
      )
      await events.waitFor(1)
      expect(seen).toEqual([undefined, 'own', 'correlation-id'])
    })

    const build = async (background: BusMiddleware['background']) => {
      bus = configureBus(
        handleWith(
          () => undefined,
          c => c.withMiddleware({ background })
        )
      ).build()
      await bus.initialize()
    }

    it('should call it once each time the bus is started', async () => {
      let calls = 0
      await build(run => {
        calls++
        run()
      })
      await bus.start()
      expect(calls).toEqual(1)
      await bus.stop()
      await bus.start()
      expect(calls).toEqual(2)
    })

    it.each([
      ['never calls run()', () => undefined],
      ['calls run() too late', (run: () => void) => void setImmediate(run)]
    ])(
      'should fail to start if it %s, and say how to fix it',
      async (_name, background) => {
        await build(background)
        const error = (await bus
          .start()
          .catch((e: unknown) => e)) as MiddlewareRunNotCalled
        expect(error).toBeInstanceOf(MiddlewareRunNotCalled)
        expect(error.message).toContain('background')
        expect(error.help).toContain('run()')
        expect(bus.state).toEqual(BusState.Stopped)
      }
    )

    it('should fail to start if it throws, and be able to start again', async () => {
      let isBroken = true
      await build(run => {
        run()
        if (isBroken) {
          throw new Error('No context')
        }
      })
      await expect(bus.start()).rejects.toThrow('No context')
      expect(bus.state).toEqual(BusState.Stopped)
      await bus.send(new TestCommand())
      expect(events.all).toHaveLength(0)
      isBroken = false
      await bus.start()
      expect(await eventsOnceDisposed()).toHaveLength(1)
    })
  })
})
