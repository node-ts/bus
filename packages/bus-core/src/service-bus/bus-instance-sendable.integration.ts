import { Command, MessageAttributes } from '@node-ts/bus-messages'
import { It, Mock, Times } from 'typemoq'
import { ReturnAddressMissing } from '../error'
import { HandlerContext, handlerFor } from '../handler'
import { Logger } from '../logger'
import {
  BusMiddleware,
  Next,
  OutgoingMessageDropped,
  OutgoingMessageDropReason
} from '../middleware'
import { OutgoingMessage } from '../outgoing-message'
import {
  defaultRecoverability,
  FAILURE_HEADER,
  fromFailureHeader
} from '../recoverability'
import {
  RecordingInMemoryQueue,
  TestCommand,
  TestCommand2,
  TestEvent,
  TestEvent2,
  testMessageTypes
} from '../test'
import { TestCommand3 } from '../test/test-command-3'
import {
  InMemoryQueue,
  MessageNotSendable,
  ReturnAddressInvalid,
  TransportHeaderReserved,
  TransportOutgoingMessage
} from '../transport'
import { sleep } from '../util'
import { InMemoryPersistence, PersistenceTransaction } from '../workflow'
import {
  TestRefusedClassWorkflow,
  testRefusedWorkflow
} from '../workflow/test/test-refused-workflow'
import { TestWorkflowState } from '../workflow/test/test-workflow-state'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'

jest.setTimeout(20_000)

const ENDPOINT_NAME = 'sendable-test-endpoint'
const BAD_ATTRIBUTE = 'a b'
const MAX_ATTEMPTS = 3
const INVALID_RETURN_ADDRESS = 'https://example.com'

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
    if (outgoing.headers['x-reserved']) {
      throw new TransportHeaderReserved('x-reserved', 'RefusingQueue')
    }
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
    },
    request: Command = new TestCommand()
  ): Promise<void> {
    await InMemoryQueue.prototype.send.call(this, request, {
      messageId: crypto.randomUUID(),
      replyTo: ENDPOINT_NAME,
      attributes: {},
      stickyAttributes: {},
      ...attributes
    })
  }

  resolveReturnAddress(address: string): string {
    if (address === INVALID_RETURN_ADDRESS) {
      throw new ReturnAddressInvalid('RefusingQueue', 'Use the name of a queue')
    }
    return address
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

/**
 * Sends a command without the attribute the transport refuses
 */
const sendAccepted = async (ctx: HandlerContext): Promise<void> =>
  ctx.send(new TestCommand2(), {
    stickyAttributes: { [BAD_ATTRIBUTE]: undefined }
  })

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

  const failureOf = () =>
    fromFailureHeader(queue.deadLetterQueue[0].raw.headers['bus-failure'])!
      .error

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

  const verifyLoggedLate = (times: Times) =>
    logger.verify(
      l =>
        l.error(
          It.is<string>(message => message.includes('had already finished')),
          It.is<{ error: { messageName: string } }>(
            ({ error }) => error.messageName === TestCommand2.NAME
          )
        ),
      times
    )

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
        let finished: number

        beforeEach(async () => {
          finished = 0
          handling = async ctx => {
            await send(ctx)
            finished++
          }
          await startBus(configure)
          await queue.receive()
          await queue.idle()
        })

        it('should let the handler finish, store nothing, and dead-letter the request as the policy decides', () => {
          expect(finished).toEqual(MAX_ATTEMPTS)
          verifyNothingSent()
          verifyDeadLettered()
        })
      }
    )

    describe('when a handler tries to catch the error and send something else', () => {
      beforeEach(async () => {
        handling = async ctx => {
          await ctx.send(new TestCommand2()).catch(() => undefined)
          await sendAccepted(ctx)
        }
        await startBus(configure)
        await queue.receive()
        await queue.idle()
      })

      it('should still fail the message, and send nothing', () => {
        verifyDeadLettered()
        verifyNothingSent()
      })
    })

    describe('when several sends are refused', () => {
      beforeEach(async () => {
        handling = async ctx => {
          await ctx.publish(new TestEvent())
          await ctx.send(new TestCommand2())
        }
        await startBus(configure)
        await queue.receive()
        await queue.idle()
      })

      it('should fail the message with the first', () => {
        verifyDeadLettered()
        expect(failureOf().name).toEqual(MessageNotSendable.name)
        expect(queue.checked[0].message.$name).toEqual(TestEvent.NAME)
      })
    })

    describe.each<[string, (ctx: HandlerContext) => unknown]>([
      [
        'a reserved header',
        async ctx =>
          ctx.send(new TestCommand2(), { attributes: { reserve: 1 } })
      ],
      [
        'an invalid delay',
        async ctx => ctx.send(new TestCommand2(), { deliverAfter: -1 })
      ],
      [
        'a delayed reply',
        async ctx => ctx.reply(new TestEvent2(), { deliverAfter: 1 } as {})
      ]
    ])('when a handler makes a mistake, such as %s', (_mistake, send) => {
      const errors: unknown[] = []

      beforeEach(async () => {
        errors.length = 0
        handling = async ctx => {
          try {
            await send(ctx)
          } catch (error) {
            errors.push(error)
          }
        }
        await startBus(configure, {
          outgoing: async (context, next) => {
            if (context.attributes.attributes.reserve) {
              context.headers['x-reserved'] = 'mine'
            }
            await next()
          }
        })
        await queue.receive({ stickyAttributes: {} })
        await queue.idle()
      })

      it('should reject the send at once, so the handler can carry on', () => {
        expect(errors).toHaveLength(1)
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
      'ctx.send() in Promise.all()',
      ctx => void Promise.all([ctx.send(new TestCommand2())])
    ],
    [
      'ctx.send() in an async helper',
      ctx => {
        const notify = async () => {
          await ctx.send(new TestCommand2())
        }
        void notify()
      }
    ],
    [
      'ctx.send() in forEach(async)',
      ctx =>
        [new TestCommand2(), new TestCommand2()].forEach(
          // eslint-disable-next-line @typescript-eslint/no-misused-promises
          async command => {
            await ctx.send(command)
          }
        )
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
        expect(queue.sent).toEqual([])
        expect(unhandledRejections).toEqual([])
        verifyLoggedLate(Times.once())
      })
    })

    describe('when a handler fails, then sends a refused message', () => {
      beforeEach(async () => {
        handling = ctx => {
          const sendLater = async () => {
            await sleep(20)
            await ctx.send(new TestCommand2())
          }
          void sendLater()
          throw new Error('Handler failed')
        }
        await startBus(configure)
        await queue.receive()
        await queue.idle()
        await sleep(50)
      })

      it('should drop the message like any other', () => {
        expect(unhandledRejections).toEqual([])
        expect(queue.checked).toEqual([])
        verifyNothingSent()
      })
    })

    describe('when a handler that has already finished sends a refused message', () => {
      let sending: Promise<void>

      beforeEach(async () => {
        const sent = new Promise<void>(resolve => {
          handling = ctx => {
            setTimeout(() => {
              sending = ctx.send(new TestCommand2())
              sending.catch(() => undefined)
              resolve()
            }, 20)
          }
        })
        await startBus(configure)
        await queue.receive()
        await sent
      })

      it('should reject to its caller', async () => {
        await expect(sending).rejects.toBeInstanceOf(MessageNotSendable)
        expect(attempts).toEqual(1)
      })
    })

    describe('when the handler throws after a refused send', () => {
      beforeEach(async () => {
        handling = async ctx => {
          await ctx.send(new TestCommand2())
          throw new Error('Handler failed')
        }
        await startBus(configure)
        await queue.receive()
        await queue.idle()
      })

      it('should report both errors, with that of the handler first', () => {
        expect(failureOf().message).toMatch(
          /Handler failed.*MessageNotSendable/s
        )
      })
    })

    describe.each<[string, (ctx: HandlerContext) => Promise<void>, number]>([
      ['failMessage()', async ctx => ctx.failMessage(), 1],
      ['returnMessage()', async ctx => ctx.returnMessage(), MAX_ATTEMPTS]
    ])(
      'when a handler calls %s after a refused send',
      (_method, settle, expectedAttempts) => {
        beforeEach(async () => {
          handling = async ctx => {
            await ctx.send(new TestCommand2())
            await settle(ctx)
          }
          await startBus(configure)
          await queue.receive()
          await queue.idle()
        })

        it('should settle the message as asked, with the refusal as its failure, as when a handler throws', () => {
          expect(attempts).toEqual(expectedAttempts)
          expect(queue.deadLetterQueue).toHaveLength(1)
          expect(failureOf().name).toEqual(MessageNotSendable.name)
          verifyNothingSent()
        })
      }
    )

    describe.each<[string, (error: unknown) => void]>([
      [
        'rethrows',
        error => {
          throw error
        }
      ],
      [
        'wraps',
        error => {
          throw new Error('Wrapped', { cause: error })
        }
      ],
      ['swallows', () => undefined]
    ])(
      'when a send is refused and its outgoing middleware %s the error',
      (_does, handleError) => {
        const seen: unknown[] = []
        const dispatched: unknown[] = []

        beforeEach(async () => {
          seen.length = 0
          dispatched.length = 0
          handling = ctx => void ctx.send(new TestCommand2())
          await startBus(configure, {
            outgoing: async (context, next) => {
              context.dispatched.catch(error => dispatched.push(error))
              try {
                await next()
              } catch (error) {
                seen.push(error)
                handleError(error)
              }
            }
          })
          await queue.receive()
          await queue.idle()
        })

        it('should give it the refusal from next(), and fail the message with that', () => {
          expect(seen).toHaveLength(MAX_ATTEMPTS)
          expect(seen[0]).toBeInstanceOf(MessageNotSendable)
          verifyDeadLettered()
          expect(unhandledRejections).toEqual([])
        })

        it('should reject dispatched as a rejected send, with the refusal as its cause', () => {
          expect(dispatched).toHaveLength(MAX_ATTEMPTS)
          expect(dispatched[0]).toBeInstanceOf(OutgoingMessageDropped)
          expect(dispatched[0]).toMatchObject({
            reason: OutgoingMessageDropReason.Rejected,
            cause: seen[0]
          })
        })
      }
    )

    describe('when a send is refused while its outgoing middleware does other work before awaiting next()', () => {
      const seen: unknown[] = []

      beforeEach(async () => {
        seen.length = 0
        handling = async ctx => ctx.send(new TestCommand2())
        await startBus(configure, {
          outgoing: async (_context, next) => {
            const sent = next()
            await sleep(5)
            await sent.catch(error => {
              seen.push(error)
              throw error
            })
          }
        })
        await queue.receive()
        await queue.idle()
      })

      it('should fail the message, and leave no unhandled rejection', () => {
        expect(unhandledRejections).toEqual([])
        verifyDeadLettered()
        verifyNothingSent()
      })

      it('should still reject next()', () => {
        expect(seen).toHaveLength(MAX_ATTEMPTS)
        expect(seen[0]).toBeInstanceOf(MessageNotSendable)
      })
    })

    describe.each<[string, () => Promise<void>]>([
      ['finishes straight away', async () => undefined],
      ['finishes after next() has rejected', async () => sleep(20)]
    ])('when middleware never awaits next(), and %s', (_when, finish) => {
      const skipAwait = async (_context: unknown, next: Next) => {
        void next()
        await finish()
      }

      describe.each<[string, BusMiddleware]>([
        ['incoming', { incoming: skipAwait }],
        ['handler', { handler: skipAwait }]
      ])('in the %s stage of a handler that throws', (_stage, middleware) => {
        beforeEach(async () => {
          handling = async () => {
            await sleep(5)
            throw new RangeError('Handler failed')
          }
          await startBus(configure, middleware)
          await queue.receive()
          await queue.idle()
        })

        it('should fail the message with the error', () => {
          expect(unhandledRejections).toEqual([])
          expect(attempts).toEqual(MAX_ATTEMPTS)
          expect(queue.deadLetterQueue).toHaveLength(1)
          expect(failureOf().name).toEqual(RangeError.name)
        })
      })

      describe('in the outgoing stage of a refused send', () => {
        beforeEach(async () => {
          handling = async ctx => ctx.send(new TestCommand2())
          await startBus(configure, { outgoing: skipAwait })
        })

        it('should fail the message being handled with the error', async () => {
          await queue.receive()
          await queue.idle()
          expect(unhandledRejections).toEqual([])
          verifyDeadLettered()
        })

        it('should reject a send outside a handler with the error', async () => {
          await expect(
            bus.send(new TestCommand2(), {
              stickyAttributes: { [BAD_ATTRIBUTE]: 'x' }
            })
          ).rejects.toBeInstanceOf(MessageNotSendable)
          expect(unhandledRejections).toEqual([])
        })
      })
    })

    describe('when outgoing middleware sets the bus-failure header, and swallows the error', () => {
      let dropped: unknown

      beforeEach(async () => {
        dropped = undefined
        await startBus(configure, {
          outgoing: async (context, next) => {
            context.dispatched.catch(error => (dropped = error))
            context.headers[FAILURE_HEADER] = 'forged'
            await next().catch(() => undefined)
          }
        })
        await bus.send(new TestCommand2())
        await sleep(5)
      })

      it('should reject dispatched as a rejected send, with the error as its cause', () => {
        expect(dropped).toBeInstanceOf(OutgoingMessageDropped)
        expect(dropped).toMatchObject({
          reason: OutgoingMessageDropReason.Rejected,
          cause: expect.any(TransportHeaderReserved)
        })
        verifyNothingSent()
      })
    })

    describe('when incoming middleware sends a refused message', () => {
      const errors: unknown[] = []

      beforeEach(async () => {
        errors.length = 0
        handling = () => undefined
        await startBus(configure, {
          incoming: async (context, next) => {
            await context
              .send(new TestCommand2())
              .catch((error: unknown) => errors.push(error))
            await next()
          }
        })
        await queue.receive()
        await queue.idle()
      })

      it('should reject the send, since it has no outbox', () => {
        expect(errors).toHaveLength(1)
        expect(errors[0]).toBeInstanceOf(MessageNotSendable)
        expect(attempts).toEqual(1)
      })
    })

    describe.each<[string, string | undefined, string]>([
      ['no return address', undefined, ReturnAddressMissing.name],
      [
        'a return address the transport refuses',
        INVALID_RETURN_ADDRESS,
        ReturnAddressInvalid.name
      ]
    ])(
      'when a handler replies to a message with %s',
      (_address, replyTo, errorName) => {
        beforeEach(async () => {
          handling = async ctx => {
            await sendAccepted(ctx)
            ;[1].forEach(
              // eslint-disable-next-line @typescript-eslint/no-misused-promises
              async () => {
                await ctx.reply(new TestEvent2())
              }
            )
          }
          await startBus(configure)
          await queue.receive({ replyTo })
          await queue.idle()
        })

        it('should dead-letter the message on its first failure, and send nothing', () => {
          expect(unhandledRejections).toEqual([])
          expect(attempts).toEqual(1)
          expect(queue.deadLetterQueue).toHaveLength(1)
          expect(failureOf().name).toEqual(errorName)
          verifyNothingSent()
        })
      }
    )

    describe.each<[string, (c: BusConfiguration) => BusConfiguration]>([
      ['function', c => c.withWorkflow(testRefusedWorkflow)],
      ['class', c => c.withWorkflow(TestRefusedClassWorkflow)]
    ])('when a %s workflow sends a refused message', (_style, withWorkflow) => {
      beforeEach(async () => {
        await startBus(c => withWorkflow(configure(c)))
        await queue.receive(undefined, new TestCommand3())
        await queue.idle()
      })

      it('should not save its state', () => {
        expect(queue.deadLetterQueue).toHaveLength(1)
        expect(failureOf().name).toEqual(MessageNotSendable.name)
        expect(persistence.length(TestWorkflowState)).toEqual(0)
        verifyNothingSent()
      })
    })
  })

  describe('when a send is refused while the workflow state of its message is being saved', () => {
    beforeEach(async () => {
      await startBus(c => c.withWorkflow(testRefusedWorkflow), {
        outgoing: async (_context, next) => {
          await sleep(20)
          await next()
        }
      })
      const save = persistence.saveWorkflowState.bind(persistence)
      persistence.saveWorkflowState = async state => {
        await sleep(50)
        return save(state)
      }
      await queue.receive(undefined, new TestCommand3())
      await queue.idle()
    })

    it('should log it rather than fail a message whose state is saved', () => {
      expect(queue.deadLetterQueue).toEqual([])
      expect(unhandledRejections).toEqual([])
      verifyLoggedLate(Times.once())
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
            It.is<string>(message => message.includes('also refused')),
            It.isAny()
          ),
        Times.once()
      )
    })

    it('should also log what joined work threw, if the work caught it', async () => {
      await expect(
        bus.transaction(async ctx => {
          sendUnawaited(ctx)
          await bus
            .transaction(async () => {
              throw new RangeError('Joined work failed')
            })
            .catch(() => undefined)
        })
      ).rejects.toBeInstanceOf(MessageNotSendable)
      verifyNothingSent()
      logger.verify(
        l =>
          l.error(
            It.is<string>(message => message.includes('joined')),
            It.is<{ error: Error }>(
              context => context.error.message === 'Joined work failed'
            )
          ),
        Times.once()
      )
    })

    it('should fail the message being handled when it joined its transaction', async () => {
      handling = async () => bus.transaction(async ctx => sendUnawaited(ctx))
      await queue.receive({ stickyAttributes: {} })
      await queue.idle()
      expect(queue.deadLetterQueue).toHaveLength(1)
      expect(failureOf().name).toEqual(MessageNotSendable.name)
      verifyNothingSent()
      expect(unhandledRejections).toEqual([])
    })

    describe.each<[string, boolean]>([
      ['catches', false],
      ['rethrows', true]
    ])(
      'and work that joined the transaction of a message throws, which its handler %s',
      (_does, rethrows) => {
        beforeEach(async () => {
          handling = async () => {
            try {
              await bus.transaction(async ctx => {
                sendUnawaited(ctx)
                throw new RangeError('Work failed')
              })
            } catch (error) {
              if (rethrows) {
                throw error
              }
            }
          }
          await queue.receive({ stickyAttributes: {} })
          await queue.idle()
        })

        it('should fail the message with both errors, each once', () => {
          expect(queue.deadLetterQueue).toHaveLength(1)
          expect(failureOf().message).toContain('failed with 2 errors')
          expect(failureOf().message).toMatch(
            /RangeError: Work failed.*MessageNotSendable/s
          )
          verifyNothingSent()
          expect(unhandledRejections).toEqual([])
        })
      }
    )

    it('should reject the transaction it joined', async () => {
      await expect(
        bus.transaction(async ctx => {
          await ctx.publish(new TestEvent())
          await bus.transaction(async joined => sendUnawaited(joined))
        })
      ).rejects.toBeInstanceOf(MessageNotSendable)
      verifyNothingSent()
    })
  })
})
