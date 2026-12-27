import { MessageAttributes } from '@node-ts/bus-messages'
import { It, Mock, Times } from 'typemoq'
import { HandlerContext, handlerFor } from '../handler'
import { Logger } from '../logger'
import { BusMiddleware } from '../middleware'
import { OutgoingMessage } from '../outgoing-message'
import { defaultRecoverability, fromFailureHeader } from '../recoverability'
import {
  RecordingInMemoryQueue,
  TestCommand,
  TestCommand2,
  TestEvent,
  TestEvent2,
  testMessageTypes
} from '../test'
import {
  InMemoryQueue,
  MessageNotSendable,
  TransportOutgoingMessage
} from '../transport'
import { sleep } from '../util'
import { InMemoryPersistence, PersistenceTransaction } from '../workflow'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'

jest.setTimeout(20_000)

const ENDPOINT_NAME = 'sendable-test-endpoint'
const BAD_ATTRIBUTE = 'a b'
const MAX_ATTEMPTS = 3

/**
 * An in-memory queue whose broker refuses a sticky attribute named `a b`, though it can receive one. It finds that out
 * before a message is sent, or only when it's sent if `isCheckBlind` is set.
 */
class RefusingQueue extends RecordingInMemoryQueue {
  isCheckBlind = false
  readonly checked: TransportOutgoingMessage[] = []
  readonly sent: string[] = []

  constructor() {
    super(
      (message, attributes) => {
        if (attributes) {
          this.assertAccepted(message.$name, attributes)
        }
        this.sent.push(message.$name)
      },
      { receiveTimeoutMs: 20, endpointName: ENDPOINT_NAME }
    )
  }

  assertSendable(outgoing: TransportOutgoingMessage): void {
    this.checked.push(outgoing)
    if (!this.isCheckBlind) {
      this.assertAccepted(outgoing.message.$name, outgoing.attributes)
    }
  }

  /**
   * Puts a request on the queue as another client could, without the bus or the check
   */
  async receive(
    attributes: Partial<MessageAttributes> = {
      stickyAttributes: { [BAD_ATTRIBUTE]: 'x' }
    }
  ): Promise<void> {
    await InMemoryQueue.prototype.send.call(this, new TestCommand(), {
      messageId: crypto.randomUUID(),
      replyTo: ENDPOINT_NAME,
      attributes: {},
      stickyAttributes: {},
      ...attributes
    })
  }

  private assertAccepted(
    messageName: string,
    { stickyAttributes }: MessageAttributes
  ): void {
    if (stickyAttributes[BAD_ATTRIBUTE] !== undefined) {
      throw new MessageNotSendable(
        messageName,
        'RefusingQueue',
        `its sticky attribute "${BAD_ATTRIBUTE}" has a space`
      )
    }
  }
}

/**
 * An in-memory persistence that records the outgoing messages it's given to store
 */
class StoreRecordingPersistence extends InMemoryPersistence {
  readonly stored: OutgoingMessage[] = []

  async storeOutgoingMessages(messages: OutgoingMessage[]): Promise<string[]> {
    this.stored.push(...messages)
    return super.storeOutgoingMessages(messages)
  }

  async beginTransaction(): Promise<PersistenceTransaction> {
    const transaction = await super.beginTransaction()
    return {
      ...transaction,
      storeOutgoingMessages: async messages => {
        this.stored.push(...messages)
        return transaction.storeOutgoingMessages(messages)
      }
    }
  }
}

type Handling = (ctx: HandlerContext, bus: BusInstance) => unknown

/**
 * What a handler sends, each in one of the ways a message can be sent
 */
const sends: [string, (ctx: HandlerContext) => Promise<void>][] = [
  ['ctx.send()', async ctx => ctx.send(new TestCommand2())],
  ['ctx.publish()', async ctx => ctx.publish(new TestEvent())],
  ['ctx.reply()', async ctx => ctx.reply(new TestEvent2())],
  [
    'ctx.send() with deliverAfter',
    async ctx => ctx.send(new TestCommand2(), { deliverAfter: 60_000 })
  ],
  [
    'ctx.publish() with deliverAt',
    async ctx =>
      ctx.publish(new TestEvent(), {
        deliverAt: new Date(Date.now() + 60_000)
      })
  ]
]

const configurations: [string, (c: BusConfiguration) => BusConfiguration][] = [
  ['without withOutbox()', c => c],
  ['with withOutbox()', c => c.withOutbox()]
]

describe('BusInstance sendable messages', () => {
  let queue: RefusingQueue
  let persistence: StoreRecordingPersistence
  let bus: BusInstance
  let logger: ReturnType<typeof Mock.ofType<Logger>>
  let handling: Handling
  let attempts: number
  const unhandledRejections: unknown[] = []
  const onUnhandledRejection = (error: unknown) =>
    unhandledRejections.push(error)

  const startBus = async (
    configure: (c: BusConfiguration) => BusConfiguration,
    ...middleware: BusMiddleware[]
  ) => {
    queue = new RefusingQueue()
    persistence = new StoreRecordingPersistence()
    logger = Mock.ofType<Logger>()
    attempts = 0
    unhandledRejections.length = 0
    bus = configure(
      Bus.configure()
        .withLogger(() => logger.object)
        .withMessageTypes(testMessageTypes)
        .withTransport(queue)
        .withPersistence(persistence)
        .withMiddleware(...middleware)
        .withRecoverability(
          defaultRecoverability({ maxAttempts: MAX_ATTEMPTS, delay: 1 })
        )
        .withHandler(
          handlerFor(TestCommand, async (_command, _attributes, ctx) => {
            attempts++
            await handling(ctx, bus)
          }),
          handlerFor(TestCommand2, () => undefined),
          handlerFor(TestEvent, () => undefined),
          handlerFor(TestEvent2, () => undefined)
        )
    ).build()
    await bus.initialize()
    await bus.start()
  }

  const verifyDeadLettered = () => {
    expect(attempts).toEqual(MAX_ATTEMPTS)
    expect(queue.deadLetterQueue).toHaveLength(1)
    const failure = fromFailureHeader(
      queue.deadLetterQueue[0].raw.headers['bus-failure']
    )
    expect(failure).toMatchObject({ failedAttempts: MAX_ATTEMPTS })
    expect(failure!.error.message).toContain(
      `RefusingQueue can't send ${queue.checked[0].message.$name}: its sticky attribute "a b" has a space`
    )
  }

  const verifyNothingSent = () => {
    expect(queue.sent).toEqual([])
    expect(persistence.stored).toEqual([])
  }

  beforeAll(() => process.on('unhandledRejection', onUnhandledRejection))
  afterAll(() => process.off('unhandledRejection', onUnhandledRejection))
  afterEach(async () => bus.dispose())

  describe.each(configurations)('%s', (_name, configure) => {
    describe.each(sends)(
      'when a handler sends a message with %s that inherits an attribute the transport refuses',
      (_method, send) => {
        const errors: unknown[] = []

        beforeEach(async () => {
          errors.length = 0
          handling = async ctx => {
            await send(ctx).catch((error: unknown) => {
              errors.push(error)
              throw error
            })
          }
          await startBus(configure)
          await queue.receive()
          await queue.idle()
        })

        it('should reject the send, store nothing, and dead-letter the request as the policy decides', () => {
          expect(errors).toHaveLength(MAX_ATTEMPTS)
          errors.forEach(error =>
            expect(error).toBeInstanceOf(MessageNotSendable)
          )
          verifyNothingSent()
          verifyDeadLettered()
        })
      }
    )

    describe('when a handler catches the error', () => {
      beforeEach(async () => {
        handling = async ctx => {
          await ctx.send(new TestCommand2()).catch(() => undefined)
          await ctx.send(new TestCommand2(), {
            stickyAttributes: { [BAD_ATTRIBUTE]: undefined }
          })
        }
        await startBus(configure)
      })

      it('should carry on without the message', async () => {
        await queue.receive()
        await queue.idle()
        expect(attempts).toEqual(1)
        expect(queue.deadLetterQueue).toEqual([])
      })
    })

    describe('when a message is sent outside a handler', () => {
      const stickyAttributes = { [BAD_ATTRIBUTE]: 'x' }

      beforeEach(async () => startBus(configure))

      it.each<[string, () => Promise<void>]>([
        [
          'bus.send()',
          async () => bus.send(new TestCommand2(), { stickyAttributes })
        ],
        [
          'bus.publish()',
          async () => bus.publish(new TestEvent(), { stickyAttributes })
        ],
        [
          'bus.send() with deliverAfter',
          async () =>
            bus.send(new TestCommand2(), {
              stickyAttributes,
              deliverAfter: 60_000
            })
        ]
      ])('should reject %s and store nothing', async (_method, send) => {
        await expect(send()).rejects.toBeInstanceOf(MessageNotSendable)
        verifyNothingSent()
      })
    })

    describe('when the check throws another error', () => {
      beforeEach(async () => {
        await startBus(configure)
        queue.assertSendable = () => {
          throw new TypeError('Cannot convert object to primitive value')
        }
      })

      it('should reject the send with it', async () => {
        await expect(bus.send(new TestCommand2())).rejects.toBeInstanceOf(
          TypeError
        )
        verifyNothingSent()
      })
    })

    describe('when outgoing middleware changes the message', () => {
      beforeEach(async () => {
        handling = async ctx => {
          await ctx.send(new TestCommand2(), { attributes: { own: 1 } })
          await ctx.reply(new TestEvent2())
        }
        await startBus(configure, {
          outgoing: async (context, next) => {
            context.headers['x-tenant'] = 'acme'
            context.attributes.attributes.added = true
            await next()
          }
        })
        await queue.receive({
          correlationId: 'correlation',
          stickyAttributes: { inherited: 'y' }
        })
        await queue.idle()
      })

      it('should check it as the middleware left it, with what it inherits', () => {
        expect(queue.checked[0]).toMatchObject({
          message: new TestCommand2(),
          attributes: {
            correlationId: 'correlation',
            attributes: { own: 1, added: true },
            stickyAttributes: { inherited: 'y' }
          },
          headers: { 'x-tenant': 'acme' }
        })
      })

      it('should only give the destination of a reply', () => {
        expect(queue.checked).toHaveLength(2)
        expect(queue.checked[0]).not.toHaveProperty('destination')
        expect(queue.checked[1]).toHaveProperty('destination', ENDPOINT_NAME)
      })
    })

    describe.each<[string, boolean]>([
      ['the check refuses', false],
      ['only the broker refuses', true]
    ])(
      'when many requests each schedule a message that %s, beside other scheduled messages',
      (_refusal, isCheckBlind) => {
        const NUM_SCHEDULED = 20

        beforeEach(async () => {
          handling = async ctx => {
            await ctx.send(new TestCommand2(), { deliverAfter: 1 })
          }
          await startBus(configure)
          queue.isCheckBlind = isCheckBlind
          for (let i = 0; i < NUM_SCHEDULED; i++) {
            await queue.receive()
            await queue.receive()
            await bus.publish(new TestEvent(), { deliverAfter: 30 })
            await sleep(10)
          }
          await queue.idle()
          for (let i = 0; i < 200 && queue.sent.length < NUM_SCHEDULED; i++) {
            await sleep(10)
          }
        })

        it('should never pause sending, and send every other message', () => {
          expect(queue.sent).toEqual(
            new Array(NUM_SCHEDULED).fill(TestEvent.NAME)
          )
          logger.verify(
            l =>
              l.warn(
                It.is<string>(message => message.startsWith('Paused')),
                It.isAny()
              ),
            Times.never()
          )
        })
      }
    )
  })

  describe('when bus.transaction() sends a message the transport refuses', () => {
    beforeEach(async () => startBus(c => c.withOutbox()))

    it('should reject and store none of its messages', async () => {
      await expect(
        bus.transaction(async ctx => {
          await ctx.publish(new TestEvent())
          await ctx.send(new TestCommand2(), {
            stickyAttributes: { [BAD_ATTRIBUTE]: 'x' }
          })
        })
      ).rejects.toBeInstanceOf(MessageNotSendable)
      verifyNothingSent()
    })
  })

  /**
   * What a handler sends without awaiting it, each in one of the ways a message can be sent
   */
  const unawaitedSends: [
    string,
    (ctx: HandlerContext, bus: BusInstance) => unknown
  ][] = [
    ['ctx.send()', ctx => void ctx.send(new TestCommand2())],
    ['ctx.publish()', ctx => void ctx.publish(new TestEvent())],
    ['ctx.reply()', ctx => void ctx.reply(new TestEvent2())],
    ['bus.send()', (_ctx, b) => void b.send(new TestCommand2())],
    ['bus.publish()', (_ctx, b) => void b.publish(new TestEvent())],
    [
      'ctx.send() with deliverAfter',
      ctx => void ctx.send(new TestCommand2(), { deliverAfter: 60_000 })
    ],
    [
      'ctx.send() followed by then()',
      ctx => void ctx.send(new TestCommand2()).then(() => undefined)
    ],
    [
      'ctx.send() followed by finally()',
      ctx => void ctx.send(new TestCommand2()).finally(() => undefined)
    ]
  ]

  describe.each(configurations)('%s', (_name, configure) => {
    describe.each(unawaitedSends)(
      'when a handler does not await a refused %s',
      (_method, send) => {
        beforeEach(async () => {
          handling = async (ctx, b) => {
            await ctx.publish(new TestEvent(), {
              stickyAttributes: { [BAD_ATTRIBUTE]: undefined }
            })
            send(ctx, b)
          }
          await startBus(configure)
          await queue.receive()
          await queue.idle()
          await sleep(5)
        })

        it('should fail the message with its error, send and store nothing, and leave no unhandled rejection', () => {
          expect(unhandledRejections).toEqual([])
          verifyNothingSent()
          expect(attempts).toEqual(MAX_ATTEMPTS)
          expect(queue.deadLetterQueue).toHaveLength(1)
          expect(
            fromFailureHeader(
              queue.deadLetterQueue[0].raw.headers['bus-failure']
            )!.error.name
          ).toEqual('MessageNotSendable')
        })
      }
    )

    describe.each<[string, (ctx: HandlerContext) => unknown]>([
      [
        'is caught',
        ctx => void ctx.send(new TestCommand2()).catch(() => undefined)
      ],
      [
        'is passed to Promise.allSettled()',
        async ctx => Promise.allSettled([ctx.send(new TestCommand2())])
      ],
      [
        'is awaited and caught later',
        async ctx => {
          const sending = ctx.send(new TestCommand2())
          await sleep(5)
          await sending.catch(() => undefined)
        }
      ]
    ])('when a refused send %s', (_use, use) => {
      beforeEach(async () => {
        handling = use
        await startBus(configure)
        await queue.receive()
        await queue.idle()
      })

      it('should let the handler carry on', () => {
        expect(attempts).toEqual(1)
        expect(queue.deadLetterQueue).toEqual([])
        expect(unhandledRejections).toEqual([])
      })
    })

    describe('when a refused send is returned from the handler', () => {
      beforeEach(async () => {
        handling = async ctx => ctx.send(new TestCommand2())
        await startBus(configure)
        await queue.receive()
        await queue.idle()
      })

      it('should fail the message once per attempt', () => {
        verifyDeadLettered()
        expect(unhandledRejections).toEqual([])
      })
    })

    describe('when a send that is accepted is not awaited', () => {
      beforeEach(async () => {
        handling = ctx => void ctx.send(new TestCommand2())
        await startBus(configure)
        await queue.receive({ stickyAttributes: {} })
        await queue.idle()
      })

      it('should send it', () => {
        expect(attempts).toEqual(1)
        expect(queue.sent).toEqual([TestCommand2.NAME])
      })
    })

    describe('when a send is refused after the handlers resolved, behind slow middleware', () => {
      beforeEach(async () => {
        handling = ctx => void ctx.send(new TestCommand2())
        await startBus(configure, {
          outgoing: async (_context, next) => {
            await sleep(20)
            await next()
          }
        })
        await queue.receive()
        await queue.idle()
        await sleep(50)
      })

      it('should log it, since nothing is left to fail', () => {
        expect(attempts).toEqual(1)
        expect(unhandledRejections).toEqual([])
        logger.verify(
          l =>
            l.error(
              It.is<string>(message =>
                message.startsWith("A send that wasn't awaited failed")
              ),
              It.is<{ error: { messageName: string } }>(
                ({ error }) => error.messageName === TestCommand2.NAME
              )
            ),
          Times.once()
        )
      })
    })

    describe('when the handler throws after a refused send it did not await', () => {
      beforeEach(async () => {
        handling = ctx => {
          void ctx.send(new TestCommand2())
          throw new Error('Handler failed')
        }
        await startBus(configure)
        await queue.receive()
        await queue.idle()
      })

      it('should report both errors', () => {
        expect(unhandledRejections).toEqual([])
        const { message } = fromFailureHeader(
          queue.deadLetterQueue[0].raw.headers['bus-failure']
        )!.error
        expect(message).toContain('Handler failed')
        expect(message).toContain('MessageNotSendable')
      })
    })

    describe('when incoming middleware does not await a refused send', () => {
      beforeEach(async () => {
        handling = () => undefined
        await startBus(configure, {
          incoming: async (context, next) => {
            if (context.message.$name === TestCommand.NAME) {
              void context.send(new TestCommand2())
            }
            await next()
          }
        })
        await queue.receive()
        await queue.idle()
        await sleep(5)
      })

      it('should log it rather than leave an unhandled rejection', () => {
        expect(attempts).toEqual(1)
        expect(unhandledRejections).toEqual([])
        logger.verify(
          l =>
            l.error(
              It.is<string>(message =>
                message.startsWith("A send that wasn't awaited failed")
              ),
              It.isAny()
            ),
          Times.once()
        )
      })
    })

    describe('when a handler does not await a reply to a message with no return address', () => {
      beforeEach(async () => {
        handling = ctx => void ctx.reply(new TestEvent2())
        await startBus(configure)
        await queue.receive({ replyTo: undefined })
        await queue.idle()
      })

      it('should dead-letter the message on its first failure', () => {
        expect(unhandledRejections).toEqual([])
        expect(attempts).toEqual(1)
        expect(queue.deadLetterQueue).toHaveLength(1)
      })
    })
  })

  describe('when a send outside a handler is refused and not awaited', () => {
    beforeEach(async () => startBus(c => c))

    it('should be an ordinary promise, so it is an unhandled rejection', async () => {
      const sending = bus.send(new TestCommand2(), {
        stickyAttributes: { [BAD_ATTRIBUTE]: 'x' }
      })
      expect(Object.getPrototypeOf(sending)).toBe(Promise.prototype)
      await expect(sending).rejects.toBeInstanceOf(MessageNotSendable)
    })
  })

  describe('when the work of bus.transaction() does not await a refused send', () => {
    const sendUnawaited = (ctx: Pick<BusInstance, 'send'>) =>
      void ctx.send(new TestCommand2(), {
        stickyAttributes: { [BAD_ATTRIBUTE]: 'x' }
      })

    beforeEach(async () => startBus(c => c.withOutbox()))

    it('should reject with its error and store none of its messages', async () => {
      await expect(
        bus.transaction(async ctx => {
          await ctx.publish(new TestEvent())
          sendUnawaited(ctx)
        })
      ).rejects.toBeInstanceOf(MessageNotSendable)
      verifyNothingSent()
      expect(unhandledRejections).toEqual([])
    })

    it('should reject with what the work throws, and log the send', async () => {
      await expect(
        bus.transaction(async ctx => {
          sendUnawaited(ctx)
          throw new RangeError('Work failed')
        })
      ).rejects.toBeInstanceOf(RangeError)
      expect(unhandledRejections).toEqual([])
      logger.verify(
        l =>
          l.error(
            It.is<string>(message =>
              message.startsWith("A send that wasn't awaited failed")
            ),
            It.isAny()
          ),
        Times.once()
      )
    })

    it('should fail the message being handled when it joined its transaction', async () => {
      handling = async () => bus.transaction(async ctx => sendUnawaited(ctx))
      await queue.receive({ stickyAttributes: {} })
      await queue.idle()
      expect(queue.deadLetterQueue).toHaveLength(1)
      verifyNothingSent()
      expect(unhandledRejections).toEqual([])
    })
  })
})
