import {
  Bus,
  BusInstance,
  defaultRecoverability,
  HandlerContext,
  handlerFor,
  MessageFailure,
  MessageNotSendable,
  ResourcesNotProvisioned,
  retry,
  sleep,
  Transport,
  WideEvent
} from '@node-ts/bus-core'
import {
  Message,
  MessageAttributeMap,
  MessageAttributes
} from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { It, Mock, Times } from 'typemoq'
import {
  HandleChecker,
  messageTypes,
  TestCommand,
  TestEvent,
  TestFailMessage,
  TestLimitsCommand,
  TestLimitsRequest,
  TestPoisonedMessage,
  TestReply,
  TestReplyRequest,
  TestRetryLaterMessage,
  TestUnhandledMessage,
  TestUnparseableMessage,
  TestUnrecoverableError,
  TestUnrecoverableMessage
} from './helpers'
import { TestSystemMessage } from './helpers/test-system-message'
import {
  messageRoundTripCases,
  RoundTripReceiver
} from './message-round-trip-cases'
import { RecordingLogger } from './recording-logger'
import { TestSerializer } from './test-serializer'

const RETRY_DELAY = 5
/**
 * How long to wait for a message that should have been removed from the queue to come back
 */
const SETTLE_WAIT_MS = 1_000
/**
 * How many times the suite's recoverability policy attempts a message before dead-lettering it
 */
const MAX_ATTEMPTS = 5
/**
 * How many messages the suite's bus handles at once
 */
const CONCURRENCY = 10
/**
 * The delay the suite's recoverability policy retries a `TestRetryLaterMessage` with, and the least that must pass before
 * it's delivered again, as a transport may round a delay to the nearest its broker supports
 */
const LONG_RETRY_DELAY = 2_000
const MIN_LONG_RETRY_DELAY = 1_000

/**
 * A message read from a transport's dead letter queue
 */
export interface DeadLetteredMessage {
  /**
   * The message that was dead-lettered
   */
  message: Message
  /**
   * The attributes it was sent with
   */
  attributes: MessageAttributes
  /**
   * The failure metadata from its `bus-failure` header, read with `fromFailureHeader()`
   */
  failure: MessageFailure | undefined
}

/**
 * Sticky attributes at the limits of a transport's broker. `accepted` and `refused` are for messages sent with `send()`
 * and `publish()`, and for replies unless they're given limits of their own. Give each
 * limit a pair of them, one just within it and one just over.
 */
export interface TransportAttributeLimits {
  /**
   * Sticky attributes the broker accepts, which must arrive as they were sent
   */
  accepted: MessageAttributeMap[]
  /**
   * Sticky attributes the broker refuses, for which `assertSendable()` must throw `MessageNotSendable`
   */
  refused: MessageAttributeMap[]
  /**
   * The same for a reply, which a transport may send another way, with other limits
   * @default the `accepted` and `refused` above
   */
  replies?: Pick<TransportAttributeLimits, 'accepted' | 'refused'> | undefined
}

/**
 * What a transport can't be tested for
 */
export interface TransportTestOptions {
  /**
   * Whether the transport parses the messages it reads. Set it to false only for one that keeps message objects as they
   * are, like `InMemoryQueue`. Otherwise the suite checks that a message that can't be parsed is dead-lettered the first
   * time it's read.
   * @default true
   */
  parsesMessages?: boolean | undefined
  /**
   * Whether `initialize()` can tell that the service queue isn't subscribed to the topic of a message, when the topic
   * exists. Set it to false only if the broker has no way to ask, as with AMQP. The suite checks that a topic
   * that doesn't exist is found missing either way, unless the transport has no `provision()`.
   * @default true
   */
  checksSubscriptions?: boolean | undefined
  /**
   * Whether the transport calls the `reportUnreadableMessage()` that `initialize()` is given for a message it can't parse, so that
   * `withWideEvents()` reports it. Set it to true to have the suite check that.
   * @default false
   */
  reportsUnreadableMessages?: boolean | undefined
}

/**
 * A suite of tests that get wrapped by the integration test setup/tear-down of an
 * implementation of a transport. The suite sends messages with nested types (Dates, class
 * instances, arrays, Maps, Sets, optional and null fields) and checks they arrive with their
 * types restored, so the transport must (de)serialize messages through
 * `coreDependencies.messageSerializer`.
 * @param transport A fully configured transport that's the subject under test
 * @param publishSystemMessage A callback that will publish a `@node-ts/bus-test:TestSystemMessage`
 * with a `systemMessage` attribute set to the value of the `testSystemAttributeValue` parameter
 * @param systemMessageTopicIdentifier An optional system message topic identifier that identifies
 * the source topic of the system message
 * @param readAllFromDeadLetterQueue A callback that waits for a message to be dead-lettered, then reads and deletes
 * all messages on the dead letter queue, with the failure metadata in each one's `bus-failure` header
 * @param attributeLimits Sticky attributes just within and just over what the transport's broker accepts. Leave it out
 * for a broker that accepts whatever it can deliver.
 * @param options What the transport can't be tested for
 *
 * The suite provisions with `bus.provision()`, then initializes without provisioning, so `initialize()` only checks
 * that what `provision()` created exists. A transport that needs resources must implement `provision()`. Before that, it
 * calls `initialize()` with messages that aren't provisioned, which must throw `ResourcesNotProvisioned`, and must not
 * stop the transport from being initialized afterwards. One of them was only provisioned in a dry run.
 *
 * It doesn't check that `dispose()` closes the transport's connections, only that it can be called twice. Run
 * `transportConnectionTests` too, which does.
 *
 * The transport must implement `sendToAddress`, so handlers can reply with `ctx.reply()`. The suite checks that a
 * message sent to the transport's own return address is received without a subscription to it, and that every
 * message the bus sends arrives with the transport's `returnAddress` (or `endpointName`) as its `replyTo`.
 *
 * The suite also sends a message that has no handler to that address. The transport must deliver it to the bus, and
 * return and dead-letter it when the bus asks, like any message that fails.
 *
 * Its bus has a concurrency of 10. The suite sends 50 messages at once, which must each arrive once, and has one of 10
 * that are handled together fail, which must be the only one that's delivered again.
 *
 * Finally, it checks that nothing logged for messages that fail, by the bus or the transport and at any level, holds
 * their body, attributes, correlation id or return address, which whoever sent them chose.
 */
export const transportTests = (
  transport: Transport,
  publishSystemMessage: (testSystemAttributeValue: string) => Promise<void>,
  systemMessageTopicIdentifier: string | undefined,
  readAllFromDeadLetterQueue: () => Promise<DeadLetteredMessage[]>,
  attributeLimits: TransportAttributeLimits = { accepted: [], refused: [] },
  {
    parsesMessages = true,
    checksSubscriptions = true,
    reportsUnreadableMessages = false
  }: TransportTestOptions = {}
): void => {
  const testCommandHandlerEmitter = new EventEmitter()
  const testEventHandlerEmitter = new EventEmitter()
  const testPoisonedMessageHandlerEmitter = new EventEmitter()
  const testSystemMessageHandlerEmitter = new EventEmitter()
  const testReplyEmitter = new EventEmitter()
  const testLimitsEmitter = new EventEmitter()
  /**
   * What the handler of a `TestLimitsRequest` does, by the id of the request
   */
  const limitsHandlers = new Map<
    string,
    (ctx: HandlerContext) => Promise<void>
  >()
  /**
   * What `next()` rejected with in the outgoing middleware, for each message the transport refused
   */
  const refusals: unknown[] = []
  // What the bus stamps as replyTo on the messages it sends
  const returnAddress = () => transport.returnAddress || transport.endpointName
  const replyRequestAttributes: MessageAttributes[] = []
  const handleChecker = Mock.ofType<HandleChecker>()
  const roundTripReceiver = new RoundTripReceiver()
  let poisonedMessageReceiptAttempts = 0
  const poisonedMessageAttemptAttributes: MessageAttributes[] = []
  const poisonedMessageFailedAttempts: number[] = []
  // The transport message of each delivery of the poisoned message, as the bus got it from the transport
  const poisonedTransportMessages: object[] = []
  let unrecoverableMessageReceiptAttempts = 0
  let failMessageReceiptAttempts = 0
  let unparseableMessageReceiptAttempts = 0
  /**
   * When each delivery of the `TestRetryLaterMessage` was handled
   */
  const retryLaterHandledAt: number[] = []
  const testRetryLaterEmitter = new EventEmitter()
  // Unique to a run, so that no earlier one can have created its topic
  const unprovisionedMessageName = `@node-ts/bus-test/test-${randomUUID()}`
  /**
   * What `initialize()` rejects with when the bus also handles a message, or undefined if it resolves
   */
  const initializeWith = async (messageName: string): Promise<unknown> => {
    try {
      await transport.initialize?.({
        handledMessageNames: [messageName],
        topicIdentifiers: [],
        isHandled: () => true,
        sendOnly: false,
        verifyResources: true,
        autoProvision: false
      })
      return undefined
    } catch (error) {
      return error
    }
  }
  const wideEvents: WideEvent[] = []
  let unprovisionedError: unknown
  let unsubscribedError: unknown
  let bus: BusInstance
  const logger = new RecordingLogger()

  describe('when the transport has been initialized', () => {
    const recoverability = defaultRecoverability({
      maxAttempts: MAX_ATTEMPTS,
      delay: RETRY_DELAY,
      unrecoverable: [TestUnrecoverableError]
    })

    beforeAll(async () => {
      // With the fixtures' generated message types, this checks the transport (de)serializes through the
      // bus' serializer, so nested types survive the round trip
      const configuration = roundTripReceiver
        .withHandlers(Bus.configure().withMessageTypes(messageTypes))
        .withSerializer(new TestSerializer())
        .withLogger(logger.factory)
        .withTransport(transport)
        .withConcurrency(CONCURRENCY)
        .withHandler(
          handlerFor(TestUnparseableMessage, () => {
            unparseableMessageReceiptAttempts++
          })
        )
        .withHandler(
          handlerFor(TestRetryLaterMessage, () => {
            retryLaterHandledAt.push(Date.now())
            if (retryLaterHandledAt.length === 1) {
              throw new Error('Failed the first time')
            }
            testRetryLaterEmitter.emit('retried')
          })
        )
        .withHandler(
          handlerFor(TestCommand, (message, attributes) => {
            handleChecker.object.check(message, attributes)
            testCommandHandlerEmitter.emit('received')
          })
        )
        .withHandler(
          handlerFor(TestEvent, (message, attributes) => {
            handleChecker.object.check(message, attributes)
            testEventHandlerEmitter.emit('received')
          })
        )
        .withHandler(
          handlerFor(TestPoisonedMessage, async (_, attributes) => {
            poisonedMessageAttemptAttributes.push(attributes)
            poisonedMessageFailedAttempts.push(
              bus.getHandlingContext()!.failedAttempts
            )
            poisonedMessageReceiptAttempts++
            testPoisonedMessageHandlerEmitter.emit(
              'received',
              poisonedMessageReceiptAttempts
            )
            throw new Error()
          })
        )
        .withCustomHandler(
          async (message, attributes) => {
            handleChecker.object.check(message, attributes)
            testSystemMessageHandlerEmitter.emit('event')
          },
          {
            resolveWith: (m: TestSystemMessage) =>
              m.$name === TestSystemMessage.NAME,
            topicIdentifier: systemMessageTopicIdentifier
          }
        )
        .withHandler(
          handlerFor(TestReplyRequest, async (request, attributes, ctx) => {
            replyRequestAttributes.push(attributes)
            await ctx.reply(new TestReply(request.id))
          })
        )
        // No topic identifier, so the transport doesn't subscribe to TestReply. It only arrives if it's sent
        // straight to the queue.
        .withCustomHandler(
          async (reply: TestReply, attributes) => {
            testReplyEmitter.emit(reply.id, reply, attributes)
          },
          { resolveWith: (m: TestReply) => m.$name === TestReply.NAME }
        )
        .withHandler(
          handlerFor(TestFailMessage, async () => {
            failMessageReceiptAttempts++
            await bus.failMessage()
          })
        )
        .withHandler(
          handlerFor(TestUnrecoverableMessage, async message => {
            unrecoverableMessageReceiptAttempts++
            throw new TestUnrecoverableError(message.id)
          })
        )
        .withHandler(
          handlerFor(TestLimitsRequest, async ({ id }, _attributes, ctx) =>
            limitsHandlers.get(id)!(ctx)
          )
        )
        .withHandler(
          handlerFor(TestLimitsCommand, ({ id }, attributes) => {
            testLimitsEmitter.emit(id, attributes)
          })
        )
        .withMiddleware({
          outgoing: async (_context, next) => {
            try {
              await next()
            } catch (error) {
              refusals.push(error)
              throw error
            }
          },
          incoming: async (context, next) => {
            if (context.message.$name === TestPoisonedMessage.NAME) {
              poisonedTransportMessages.push(context.transportMessage)
            }
            await next()
          }
        })
        .withRecoverability(failure =>
          failure.message.$name === TestRetryLaterMessage.NAME
            ? retry(LONG_RETRY_DELAY)
            : recoverability(failure)
        )
      if (reportsUnreadableMessages) {
        configuration.withWideEvents(event => wideEvents.push(event))
      }
      bus = configuration.build()

      // Provisioned as a deploy would, so initialize() only checks the resources exist and creates nothing
      await bus.provision()
      if (transport.provision) {
        await transport.provision({
          handledMessageNames: [unprovisionedMessageName],
          topicIdentifiers: [],
          messageNames: [unprovisionedMessageName],
          sendOnly: false,
          sendsAnyMessage: false,
          dryRun: true
        })
        unprovisionedError = await initializeWith(unprovisionedMessageName)
        if (checksSubscriptions) {
          // Its topic is provisioned, since the bus has its message type, but the bus has no handler for it
          unsubscribedError = await initializeWith(TestUnhandledMessage.NAME)
        }
      }
      await bus.initialize()
      await bus.start()
    })

    afterAll(async () => bus.dispose())

    if (transport.provision) {
      describe('when it was initialized for a message that was only provisioned in a dry run', () => {
        it('should throw ResourcesNotProvisioned', () => {
          expect(unprovisionedError).toBeInstanceOf(ResourcesNotProvisioned)
        })
      })
    }

    if (transport.provision && checksSubscriptions) {
      describe('when it was initialized for a message whose topic its queue is not subscribed to', () => {
        it('should throw ResourcesNotProvisioned', () => {
          expect(unsubscribedError).toBeInstanceOf(ResourcesNotProvisioned)
        })
      })
    }

    describe('when a system message is received', () => {
      const attrValue = randomUUID()

      it('should handle the system message', async () => {
        const messageHandled = new Promise<void>(resolve =>
          testSystemMessageHandlerEmitter.on('event', resolve)
        )
        await publishSystemMessage(attrValue)
        await messageHandled
        handleChecker.verify(
          h =>
            h.check(
              It.isAny(),
              It.isObjectWith<MessageAttributes>({
                attributes: { systemMessage: attrValue }
              })
            ),
          Times.once()
        )
      })
    })

    describe('when sending a command', () => {
      const testCommand = new TestCommand(randomUUID(), new Date())
      const messageOptions: MessageAttributes = {
        correlationId: randomUUID(),
        messageId: randomUUID(),
        attributes: {
          attribute1: 'a',
          attribute2: 1
        },
        stickyAttributes: {
          attribute1: 'b',
          attribute2: 2
        }
      }

      beforeAll(async () => {
        const messageHandled = new Promise(resolve =>
          testCommandHandlerEmitter.once('received', resolve)
        )
        await bus.send(testCommand, messageOptions)
        await messageHandled
      })

      it('should receive and dispatch to the handler', () => {
        handleChecker.verify(
          h =>
            h.check(
              It.isAny(),
              It.isObjectWith<MessageAttributes>(messageOptions)
            ),
          Times.once()
        )
      })

      it('should keep the messageId given by the caller', () => {
        handleChecker.verify(
          h =>
            h.check(
              It.isAny(),
              It.is<MessageAttributes>(
                attributes => attributes.messageId === messageOptions.messageId
              )
            ),
          Times.once()
        )
      })

      it('should deserialize the command as a class instance with its nested types', () => {
        handleChecker.verify(
          h =>
            h.check(
              It.is<TestCommand>(
                message =>
                  message instanceof TestCommand &&
                  message.value === testCommand.value &&
                  message.date instanceof Date &&
                  message.date.getTime() === testCommand.date.getTime()
              ),
              It.isAny()
            ),
          Times.once()
        )
      })
    })

    messageRoundTripCases(() => bus, roundTripReceiver)

    describe('when sending a message straight to its return address', () => {
      const message = new TestReply(randomUUID())
      const messageAttributes: MessageAttributes = {
        correlationId: randomUUID(),
        messageId: randomUUID(),
        sentAt: new Date().toISOString(),
        replyTo: 'another-endpoint',
        attributes: { attribute1: 'a', attribute2: 1 },
        stickyAttributes: { attribute3: true }
      }
      let receivedMessage: TestReply
      let receivedAttributes: MessageAttributes

      beforeAll(async () => {
        if (!transport.sendToAddress) {
          throw new Error(
            `${transport.constructor.name} must implement sendToAddress() so handlers can reply with ctx.reply()`
          )
        }
        const received = once(testReplyEmitter, message.id)
        await transport.sendToAddress(
          returnAddress(),
          message,
          messageAttributes
        )
        ;[receivedMessage, receivedAttributes] = (await received) as [
          TestReply,
          MessageAttributes
        ]
      })

      it('should receive it without a subscription to it', () => {
        // A custom handler gets the message as a plain object
        expect(receivedMessage).toMatchObject({ ...message })
      })

      it('should receive it with its attributes, including its return address', () => {
        expect(receivedAttributes).toMatchObject(messageAttributes)
      })
    })

    describe('when a handler replies to a request', () => {
      const request = new TestReplyRequest(randomUUID())
      const requestAttributes: Partial<MessageAttributes> = {
        correlationId: randomUUID(),
        stickyAttributes: { workflowId: randomUUID() }
      }
      let reply: TestReply
      let replyAttributes: MessageAttributes

      beforeAll(async () => {
        const replied = once(testReplyEmitter, request.id)
        await bus.send(request, requestAttributes)
        ;[reply, replyAttributes] = (await replied) as [
          TestReply,
          MessageAttributes
        ]
      })

      it('should receive the request with the return address of the sender', () => {
        expect(replyRequestAttributes).toHaveLength(1)
        expect(replyRequestAttributes[0].replyTo).toEqual(returnAddress())
      })

      it('should deliver the reply to the queue at the return address', () => {
        expect(reply).toMatchObject({ ...new TestReply(request.id) })
      })

      it('should give the reply the correlation id and sticky attributes of the request', () => {
        expect(replyAttributes).toMatchObject({
          correlationId: requestAttributes.correlationId,
          stickyAttributes: requestAttributes.stickyAttributes,
          replyTo: returnAddress()
        })
      })
    })

    describe('when publishing an event', () => {
      const testEvent = new TestEvent()
      const messageOptions: MessageAttributes = {
        correlationId: randomUUID(),
        attributes: {
          foo: 'bar'
        },
        stickyAttributes: {}
      }

      beforeAll(async () => {
        const messageHandled = new Promise(resolve =>
          testEventHandlerEmitter.once('received', resolve)
        )
        await bus.publish(testEvent, messageOptions)
        await messageHandled
      })

      it('should receive and dispatch to the handler', () => {
        handleChecker.verify(
          h =>
            h.check(
              It.isAnyObject(TestEvent),
              It.isObjectWith<MessageAttributes>(messageOptions)
            ),
          Times.once()
        )
      })

      it('should arrive with the messageId and sentAt stamped by the bus', () => {
        handleChecker.verify(
          h =>
            h.check(
              It.isAnyObject(TestEvent),
              It.is<MessageAttributes>(
                attributes =>
                  attributes.correlationId === messageOptions.correlationId &&
                  typeof attributes.messageId === 'string' &&
                  attributes.messageId.length > 0 &&
                  typeof attributes.sentAt === 'string' &&
                  new Date(attributes.sentAt).toISOString() ===
                    attributes.sentAt
              )
            ),
          Times.once()
        )
      })
    })

    describe('when handing a poisoned message', () => {
      const poisonedMessage = new TestPoisonedMessage(randomUUID())
      let deadMessages: DeadLetteredMessage[]

      beforeAll(async () => {
        const messageHandled = new Promise<void>(resolve => {
          testPoisonedMessageHandlerEmitter.on('received', attempts => {
            if (attempts >= MAX_ATTEMPTS) {
              resolve()
            }
          })
        })
        await bus.publish(poisonedMessage)
        await messageHandled

        deadMessages = await readAllFromDeadLetterQueue()
      })

      it('should retry processing of the message then fail to the dead letter queue', () => {
        expect(deadMessages).toHaveLength(1)
        const [deadMessage] = deadMessages
        expect(deadMessage.message).toMatchObject(poisonedMessage)
      })

      it('should count the failed attempts up on each delivery', () => {
        expect(poisonedMessageFailedAttempts).toEqual(
          Array.from({ length: MAX_ATTEMPTS }, (_, attempt) => attempt)
        )
      })

      it('should read each delivery as a different transport message', () => {
        expect(poisonedTransportMessages).toHaveLength(MAX_ATTEMPTS)
        const [first, ...retries] = poisonedTransportMessages
        retries.forEach(retry => expect(retry).not.toBe(first))
        expect(new Set(poisonedTransportMessages).size).toEqual(MAX_ATTEMPTS)
      })

      it('should dead-letter it once it has been attempted maxAttempts times', () => {
        expect(poisonedMessageReceiptAttempts).toEqual(MAX_ATTEMPTS)
      })

      it('should add the failure metadata to the dead-lettered message', () => {
        const [firstAttempt] = poisonedMessageAttemptAttributes
        const [{ failure }] = deadMessages
        expect(failure).toMatchObject({
          error: { name: 'Error' },
          failedAttempts: MAX_ATTEMPTS,
          endpoint: transport.endpointName,
          messageId: firstAttempt.messageId
        })
        expect(new Date(failure!.failedAt).toISOString()).toEqual(
          failure!.failedAt
        )
      })

      it('should keep the messageId and sentAt across retries', () => {
        const [firstAttempt] = poisonedMessageAttemptAttributes
        expect(firstAttempt.messageId).toBeDefined()
        expect(firstAttempt.sentAt).toBeDefined()
        poisonedMessageAttemptAttributes.forEach(attempt => {
          expect(attempt.messageId).toEqual(firstAttempt.messageId)
          expect(attempt.sentAt).toEqual(firstAttempt.sentAt)
        })
      })

      it('should keep the messageId and sentAt in the dead letter queue', () => {
        const [firstAttempt] = poisonedMessageAttemptAttributes
        const [deadMessage] = deadMessages
        expect(deadMessage.attributes.messageId).toEqual(firstAttempt.messageId)
        expect(deadMessage.attributes.sentAt).toEqual(firstAttempt.sentAt)
      })
    })

    describe('when a message fails with an unrecoverable error', () => {
      const unrecoverableMessage = new TestUnrecoverableMessage(randomUUID())
      let deadMessages: DeadLetteredMessage[]

      beforeAll(async () => {
        await bus.publish(unrecoverableMessage)
        deadMessages = await readAllFromDeadLetterQueue()
      })

      it('should dead-letter it on its first failure', () => {
        expect(unrecoverableMessageReceiptAttempts).toEqual(1)
        expect(deadMessages).toHaveLength(1)
        expect(deadMessages[0].message).toMatchObject(unrecoverableMessage)
      })

      it('should add the error to the failure metadata', () => {
        expect(deadMessages[0].failure).toMatchObject({
          error: {
            name: 'TestUnrecoverableError',
            message: `Message ${unrecoverableMessage.id} can never be handled`
          },
          failedAttempts: 1,
          endpoint: transport.endpointName
        })
        expect(deadMessages[0].failure!.error.stack).toContain(
          'TestUnrecoverableError'
        )
      })
    })

    describe('when 50 messages are sent at once', () => {
      const ids = Array.from({ length: 50 }, () => randomUUID()).sort()
      const received: string[] = []

      beforeAll(async () => {
        const allReceived = Promise.all(
          ids.map(async id => once(testLimitsEmitter, id))
        )
        ids.forEach(id => testLimitsEmitter.on(id, () => received.push(id)))
        await Promise.all(
          ids.map(async id => bus.send(new TestLimitsCommand(id)))
        )
        await allReceived
        await sleep(SETTLE_WAIT_MS)
      })

      it('should receive each of them once', () => {
        expect(received.sort()).toEqual(ids)
      })
    })

    describe(`when one of ${CONCURRENCY} messages that are handled together fails`, () => {
      const ids = Array.from({ length: CONCURRENCY }, () => randomUUID())
      const [failingId, ...otherIds] = ids
      const handled: string[] = []

      beforeAll(async () => {
        const events = new EventEmitter()
        const allStarted = once(events, 'all-started')
        const retried = once(events, 'retried')
        ids.forEach(id =>
          limitsHandlers.set(id, async () => {
            handled.push(id)
            if (handled.length > CONCURRENCY) {
              events.emit('retried')
              return
            }
            if (handled.length === CONCURRENCY) {
              events.emit('all-started')
            }
            await allStarted
            if (id === failingId) {
              throw new Error('Failed the first time')
            }
          })
        )
        await Promise.all(
          ids.map(async id => bus.send(new TestLimitsRequest(id)))
        )
        await retried
        await sleep(SETTLE_WAIT_MS)
      })

      it('should only receive that one again', () => {
        expect(handled.sort()).toEqual(
          [failingId, failingId, ...otherIds].sort()
        )
      })
    })

    describe('when a message is retried after a longer delay', () => {
      beforeAll(async () => {
        const retried = once(testRetryLaterEmitter, 'retried')
        await bus.send(new TestRetryLaterMessage(randomUUID()))
        await retried
      })

      it('should not deliver it again before the delay ends', () => {
        const [failedAt, retriedAt] = retryLaterHandledAt
        expect(retriedAt - failedAt).toBeGreaterThanOrEqual(
          MIN_LONG_RETRY_DELAY
        )
      })
    })

    if (parsesMessages) {
      describe('when a message cannot be parsed', () => {
        const unparseableMessage = new TestUnparseableMessage(randomUUID())
        const messageId = randomUUID()
        let deadMessages: DeadLetteredMessage[]

        beforeAll(async () => {
          await bus.send(unparseableMessage, { messageId })
          deadMessages = await readAllFromDeadLetterQueue()

          const nextMessageHandled = once(testCommandHandlerEmitter, 'received')
          await bus.send(new TestCommand(randomUUID(), new Date()))
          await nextMessageHandled
        })

        it('should dead-letter it without handling it', () => {
          expect(deadMessages).toHaveLength(1)
          expect(deadMessages[0].message).toMatchObject({
            ...unparseableMessage
          })
          expect(unparseableMessageReceiptAttempts).toEqual(0)
        })

        it('should add the error to the failure metadata, on its first attempt', () => {
          expect(deadMessages[0].failure).toMatchObject({
            error: {
              name: 'SyntaxError',
              message: 'The body of the message cannot be parsed'
            },
            failedAttempts: 1,
            endpoint: transport.endpointName,
            messageId
          })
        })

        if (reportsUnreadableMessages) {
          it('should report it once, as a wide event', () => {
            expect(
              wideEvents.filter(event => event.messageId === messageId)
            ).toMatchObject([
              {
                outcome: 'dead-lettered',
                attempt: 1,
                endpoint: transport.endpointName,
                error: { name: 'SyntaxError' }
              }
            ])
          })
        }
      })
    }

    const testAccepted = (
      method: string,
      accepted: MessageAttributeMap[],
      send: (
        ctx: HandlerContext,
        command: TestLimitsCommand,
        stickyAttributes: MessageAttributeMap
      ) => Promise<void>
    ) =>
      accepted.forEach((stickyAttributes, index) =>
        describe(`when a handler calls ${method} with accepted sticky attributes ${index}`, () => {
          const request = new TestLimitsRequest(randomUUID())
          let received: MessageAttributes

          beforeAll(async () => {
            limitsHandlers.set(request.id, async ctx =>
              send(ctx, new TestLimitsCommand(request.id), stickyAttributes)
            )
            const arrived = once(testLimitsEmitter, request.id)
            await bus.send(request)
            ;[received] = (await arrived) as [MessageAttributes]
          })

          it('should receive it with them', () => {
            expect(received.stickyAttributes).toEqual(stickyAttributes)
          })
        })
      )

    const testRefused = (
      methods: string,
      refused: MessageAttributeMap[],
      sendEach: ((
        ctx: HandlerContext,
        command: TestLimitsCommand,
        stickyAttributes: MessageAttributeMap
      ) => Promise<void>)[]
    ) =>
      refused.forEach((stickyAttributes, index) =>
        describe(`when a handler calls ${methods} with refused sticky attributes ${index}`, () => {
          const request = new TestLimitsRequest(randomUUID())
          let deadMessages: DeadLetteredMessage[]

          beforeAll(async () => {
            refusals.length = 0
            limitsHandlers.set(request.id, async ctx => {
              for (const send of sendEach) {
                await send(
                  ctx,
                  new TestLimitsCommand(request.id),
                  stickyAttributes
                )
              }
            })
            await bus.send(request)
            deadMessages = await readAllFromDeadLetterQueue()
          })

          it('should refuse each message before any is sent', () => {
            expect(refusals).toHaveLength(sendEach.length * MAX_ATTEMPTS)
            refusals.forEach(refusal =>
              expect(refusal).toBeInstanceOf(MessageNotSendable)
            )
          })

          it('should retry the message being handled, then dead-letter it', () => {
            expect(deadMessages).toHaveLength(1)
            expect(deadMessages[0].message).toMatchObject({ ...request })
            expect(deadMessages[0].failure).toMatchObject({
              error: { name: 'MessageNotSendable' },
              failedAttempts: MAX_ATTEMPTS
            })
          })
        })
      )

    const { accepted, refused, replies = attributeLimits } = attributeLimits
    testAccepted('ctx.send()', accepted, async (ctx, command, attributes) =>
      ctx.send(command, { stickyAttributes: attributes })
    )
    testAccepted(
      'ctx.reply()',
      replies.accepted,
      async (ctx, command, attributes) =>
        ctx.reply(command, { stickyAttributes: attributes })
    )
    testRefused('ctx.send() and ctx.publish()', refused, [
      async (ctx, command, stickyAttributes) =>
        ctx.send(command, { stickyAttributes }),
      async (ctx, _command, stickyAttributes) =>
        ctx.publish(new TestEvent(), { stickyAttributes }),
      async (ctx, command, stickyAttributes) =>
        ctx.send(command, { stickyAttributes, deliverAfter: 1 })
    ])
    testRefused('ctx.reply()', replies.refused, [
      async (ctx, command, stickyAttributes) =>
        ctx.reply(command, { stickyAttributes })
    ])

    describe('when a message has no handler', () => {
      const unhandledMessage = new TestUnhandledMessage(randomUUID())
      const messageId = randomUUID()
      let deadMessages: DeadLetteredMessage[]

      beforeAll(async () => {
        await transport.sendToAddress!(returnAddress(), unhandledMessage, {
          messageId,
          attributes: {},
          stickyAttributes: {}
        })
        deadMessages = await readAllFromDeadLetterQueue()
      })

      it('should dead-letter it rather than delete it', () => {
        expect(deadMessages).toHaveLength(1)
        expect(deadMessages[0].message).toMatchObject({ ...unhandledMessage })
      })

      it('should retry it first, and name it in the failure metadata', () => {
        expect(deadMessages[0].failure).toMatchObject({
          error: {
            name: 'HandlerNotRegistered',
            message: `No handler is registered for message ${TestUnhandledMessage.NAME}`
          },
          failedAttempts: MAX_ATTEMPTS,
          endpoint: transport.endpointName,
          messageId
        })
      })
    })

    describe('when failing a message', () => {
      const messageToFail = new TestFailMessage(randomUUID())
      const correlationId = randomUUID()
      const messageId = randomUUID()
      const sentAt = new Date().toISOString()
      let deadLetterQueueMessages: DeadLetteredMessage[]

      beforeAll(async () => {
        await bus.publish(messageToFail, { correlationId, messageId, sentAt })
        deadLetterQueueMessages = await readAllFromDeadLetterQueue()

        // A message that fail() left unsettled would be redelivered, or hold up the queue behind it
        const nextMessageHandled = new Promise(resolve =>
          testCommandHandlerEmitter.once('received', resolve)
        )
        await bus.send(new TestCommand(randomUUID(), new Date()))
        await nextMessageHandled
        await sleep(SETTLE_WAIT_MS)
      })

      it('should remove it from the service queue', () => {
        expect(failMessageReceiptAttempts).toEqual(1)
      })

      it('should forward it to the dead letter queue', () => {
        const deadLetterMessage = deadLetterQueueMessages.find(
          msg => msg.message.$name === messageToFail.$name
        )
        expect(deadLetterMessage).toBeDefined()
        expect(deadLetterMessage!.message).toMatchObject(messageToFail)
      })

      it('should only have received the message once', () => {
        const receiveCount = deadLetterQueueMessages.filter(
          msg => msg.message.$name === messageToFail.$name
        ).length
        expect(receiveCount).toEqual(1)
      })

      it('should retain the same message attributes', () => {
        const deadLetterMessage = deadLetterQueueMessages.find(
          msg => msg.message.$name === messageToFail.$name
        )
        expect(deadLetterMessage?.attributes).toMatchObject({
          correlationId,
          messageId,
          sentAt
        })
      })

      it('should add the failure metadata to the dead-lettered message', () => {
        const deadLetterMessage = deadLetterQueueMessages.find(
          msg => msg.message.$name === messageToFail.$name
        )
        expect(deadLetterMessage?.failure).toMatchObject({
          error: { name: 'FailMessageRequested' },
          failedAttempts: 1,
          endpoint: transport.endpointName,
          messageId
        })
      })
    })

    describe('when messages with recognisable values fail', () => {
      const values = {
        body: `body-${randomUUID()}`,
        attribute: `attribute-${randomUUID()}`,
        'sticky attribute': `sticky-${randomUUID()}`,
        'correlation id': `correlation-${randomUUID()}`,
        'return address': `address-${randomUUID()}`
      }
      const attributes: Partial<MessageAttributes> = {
        correlationId: values['correlation id'],
        replyTo: values['return address'],
        attributes: { attribute1: values.attribute },
        stickyAttributes: { attribute2: values['sticky attribute'] }
      }
      const failures: Record<string, (ctx: HandlerContext) => Promise<void>> = {
        throw: async () => {
          throw new TestUnrecoverableError('of a message')
        },
        fail: async ctx => ctx.failMessage(),
        // To a queue that doesn't exist
        reply: async ctx => ctx.reply(new TestReply(values.body)),
        // The first attempt returns it
        return: async ctx =>
          bus.getHandlingContext()!.failedAttempts
            ? ctx.failMessage()
            : ctx.returnMessage()
      }
      const deadMessages: DeadLetteredMessage[] = []

      beforeAll(async () => {
        for (const [name, fail] of Object.entries(failures)) {
          const request = new TestLimitsRequest(`${values.body}-${name}`)
          limitsHandlers.set(request.id, fail)
          await bus.send(request, attributes)
          deadMessages.push(...(await readAllFromDeadLetterQueue()))
        }
        if (parsesMessages) {
          await bus.send(new TestUnparseableMessage(values.body), attributes)
          deadMessages.push(...(await readAllFromDeadLetterQueue()))
        }
      })

      it('should dead-letter each of them', () => {
        expect(deadMessages.map(({ failure }) => failure?.error.name)).toEqual([
          'TestUnrecoverableError',
          'FailMessageRequested',
          // A transport whose addresses have a form of their own refuses this one before it looks for the queue
          expect.stringMatching(/^(EndpointNotFound|ReturnAddressInvalid)$/),
          'FailMessageRequested',
          ...(parsesMessages ? ['SyntaxError'] : [])
        ])
      })

      it.each(Object.entries(values))('should not log the %s', (_, value) => {
        expect(logger.logs).not.toEqual([])
        expect(logger.holding(value)).toEqual([])
      })
    })

    describe('when the bus is disposed twice', () => {
      it('should dispose the transport without an error', async () => {
        await bus.dispose()
        await expect(bus.dispose()).resolves.toBeUndefined()
      })
    })
  })
}
