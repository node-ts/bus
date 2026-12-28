import { EventEmitter, once } from 'node:events'
import { It, Mock, Times } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import {
  deadLetter,
  FAILURE_HEADER,
  fromFailureHeader,
  MessageFailure,
  retry
} from '../recoverability'
import {
  RecordingInMemoryQueue,
  TestCommand,
  TestCommand2,
  testMessageTypes
} from '../test'
import {
  InMemoryMessage,
  InMemoryQueue,
  MessageNotSendable,
  TransportMessage
} from '../transport'
import { Milliseconds } from '../util'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'

type SettlementMethod = 'deleteMessage' | 'returnMessage' | 'fail'

/**
 * An in-memory queue that calls `onSettling` before it deletes, returns or dead-letters a message, which can throw to
 * fail it like a broker that's unavailable
 */
class ObservedQueue extends RecordingInMemoryQueue {
  constructor(private readonly onSettling: (method: SettlementMethod) => void) {
    super(() => undefined, { receiveTimeoutMs: 50 })
  }

  async deleteMessage(
    message: TransportMessage<InMemoryMessage>
  ): Promise<void> {
    this.onSettling('deleteMessage')
    await super.deleteMessage(message)
  }

  async returnMessage(
    message: TransportMessage<InMemoryMessage>,
    delay: Milliseconds
  ): Promise<void> {
    this.onSettling('returnMessage')
    await super.returnMessage(message, delay)
  }

  async fail(
    message: TransportMessage<InMemoryMessage>,
    failure: MessageFailure
  ): Promise<void> {
    this.onSettling('fail')
    await super.fail(message, failure)
  }
}

/**
 * Builds a bus that handles `TestCommand`, and always fails `TestCommand2`
 */
const buildBus = (
  queue: InMemoryQueue,
  logger: Logger,
  onPolicy: () => ReturnType<typeof retry> | ReturnType<typeof deadLetter>
): BusInstance =>
  Bus.configure()
    .withMessageTypes(testMessageTypes)
    .withLogger(() => logger)
    .withTransport(queue)
    .withConcurrency(1)
    .withRecoverability(onPolicy)
    .withHandler(handlerFor(TestCommand, () => undefined))
    .withHandler(
      handlerFor(TestCommand2, () => {
        throw new Error('Handler failed')
      })
    )
    .build()

describe('BusInstance settlement', () => {
  describe('when messages are deleted, returned and dead-lettered', () => {
    const logger = Mock.ofType<Logger>()
    const steps: { step: string; handling: string | undefined }[] = []
    let bus: BusInstance

    beforeAll(async () => {
      const recordStep = (step: string) =>
        steps.push({
          step,
          handling: bus.getHandlingContext()?.attributes.messageId
        })
      const queue = new ObservedQueue(recordStep)
      let policyCalls = 0
      bus = buildBus(queue, logger.object, () => {
        recordStep('policy')
        return ++policyCalls === 1 ? retry(0) : deadLetter()
      })
      await bus.initialize()
      await bus.start()

      const deleted = once(queue.settled, 'deleted')
      await bus.send(new TestCommand(), { messageId: 'handled' })
      await deleted
      const failed = once(queue.settled, 'failed')
      await bus.send(new TestCommand2(), { messageId: 'failing' })
      await failed
    })

    afterAll(async () => bus.dispose())

    it('should call the policy and the transport in the handling context of the message', () => {
      expect(steps).toEqual([
        { step: 'deleteMessage', handling: 'handled' },
        { step: 'policy', handling: 'failing' },
        { step: 'returnMessage', handling: 'failing' },
        { step: 'policy', handling: 'failing' },
        { step: 'fail', handling: 'failing' }
      ])
    })

    it('should log the message it moves to the dead letter queue, with why', () => {
      logger.verify(
        l =>
          l.warn(
            'Moving message to the dead letter queue',
            It.is<{ messageName: string; failure: MessageFailure }>(
              ({ messageName, failure }) =>
                messageName === TestCommand2.NAME &&
                failure.messageId === 'failing' &&
                failure.failedAttempts === 2 &&
                failure.error.message === 'Handler failed'
            )
          ),
        Times.once()
      )
    })
  })

  describe('when the broker would refuse the retry of a message however often it is tried', () => {
    const logger = Mock.ofType<Logger>()
    const attempts: SettlementMethod[] = []
    let queue: ObservedQueue
    let bus: BusInstance

    beforeAll(async () => {
      queue = new ObservedQueue(attempted => {
        attempts.push(attempted)
        if (attempted === 'returnMessage') {
          throw new MessageNotSendable(
            TestCommand2.NAME,
            'ObservedQueue',
            'its headers leave no room to count another attempt'
          )
        }
      })
      bus = buildBus(queue, logger.object, () => retry(0))
      await bus.initialize()
      await bus.start()
      const failed = once(queue.settled, 'failed')
      await bus.send(new TestCommand2(), { messageId: 'failing' })
      await failed
    })

    afterAll(async () => bus.dispose())

    it('should dead-letter it with the error of its handler, not that of the transport', () => {
      expect(attempts).toEqual(['returnMessage', 'fail'])
      const [{ raw }] = queue.deadLetterQueue
      expect(fromFailureHeader(raw.headers[FAILURE_HEADER])).toMatchObject({
        error: { message: 'Handler failed' },
        messageId: 'failing',
        failedAttempts: 1
      })
    })

    it('should log why it could not be retried', () => {
      logger.verify(
        l =>
          l.warn(
            "The broker would refuse the retry of a message however often it's tried, so the message will be moved to the dead letter queue",
            It.is<{ messageId: string; error: { message: string } }>(
              ({ messageId, error }) =>
                messageId === 'failing' &&
                error.message.includes('leave no room to count another attempt')
            )
          ),
        Times.once()
      )
    })
  })

  describe.each<
    [SettlementMethod, TestCommand | TestCommand2, 'retry' | 'deadLetter']
  >([
    ['deleteMessage', new TestCommand(), 'retry'],
    ['returnMessage', new TestCommand2(), 'retry'],
    ['fail', new TestCommand2(), 'deadLetter']
  ])(
    'when the transport fails to settle a message with %s()',
    (method, command, action) => {
      const logger = Mock.ofType<Logger>()
      const attempts: SettlementMethod[] = []
      let bus: BusInstance

      beforeAll(async () => {
        const events = new EventEmitter()
        const queue = new ObservedQueue(attempted => {
          attempts.push(attempted)
          events.emit('attempted')
          throw new Error('Broker unavailable')
        })
        bus = buildBus(queue, logger.object, () =>
          action === 'retry' ? retry(0) : deadLetter()
        )
        await bus.initialize()
        await bus.start()
        const attempted = once(events, 'attempted')
        await bus.send(command, { messageId: 'unsettled' })
        await attempted
        // Waits for the worker to finish with the message, so another attempt to settle it is caught
        await bus.stop()
      })

      afterAll(async () => bus.dispose())

      it('should try once, and not settle it another way', () => {
        expect(attempts).toEqual([method])
      })

      it('should log the error of the transport, and which message it was', () => {
        logger.verify(
          l =>
            l.error(
              'Failed to handle and dispatch message from transport',
              It.is<{
                messageName: string
                messageId: string
                error: { message: string }
              }>(
                ({ messageName, messageId, error }) =>
                  messageName === command.$name &&
                  messageId === 'unsettled' &&
                  error.message === 'Broker unavailable'
              )
            ),
          Times.once()
        )
      })
    }
  )

  describe('when a custom transport reads a message whose body is null', () => {
    class NullBodyQueue extends RecordingInMemoryQueue {
      async readNextMessage(): Promise<
        TransportMessage<InMemoryMessage> | undefined
      > {
        const message = await super.readNextMessage()
        return message && { ...message, domainMessage: null as never }
      }
    }
    const queue = new NullBodyQueue(() => undefined, { receiveTimeoutMs: 50 })
    let bus: BusInstance
    let failure: MessageFailure

    beforeAll(async () => {
      let attempts = 0
      bus = buildBus(queue, Mock.ofType<Logger>().object, () => {
        attempts++
        if (attempts > 1) {
          throw new Error('Policy failed')
        }
        return retry(0)
      })
      await bus.initialize()
      await bus.start()
      const failed = once(queue.settled, 'failed')
      await bus.send(new TestCommand())
      ;[, failure] = (await failed) as [unknown, MessageFailure]
    })

    afterAll(async () => bus.dispose())

    it('should retry it, then dead-letter it', () => {
      expect(failure).toMatchObject({ failedAttempts: 2 })
      expect(queue.depth).toEqual(0)
    })
  })
})
