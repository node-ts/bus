import { EventEmitter, once } from 'node:events'
import { It, Mock, Times } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { deadLetter, MessageFailure, retry } from '../recoverability'
import { RecordingInMemoryQueue, TestCommand, testMessageTypes } from '../test'
import { InMemoryMessage, TransportMessage } from '../transport'
import { Milliseconds, sleep } from '../util'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'

const LIMIT = 3
const ABANDONED_LOG = 'Earlier deliveries of a message ended without'

/**
 * An in-memory queue that says how often each message was abandoned, as a broker would: `abandoned` has the count of the
 * messages with each `messageId`
 */
class AbandoningQueue extends RecordingInMemoryQueue {
  readonly abandoned = new Map<string, number>()
  /**
   * How long each message was set aside for
   */
  readonly setAsideFor = new Map<string, Milliseconds>()
  failsToDeadLetter = false

  constructor() {
    super(() => undefined, { receiveTimeoutMs: 50 })
  }

  async readNextMessage(): Promise<
    TransportMessage<InMemoryMessage> | undefined
  > {
    const message = await super.readNextMessage()
    return (
      message && {
        ...message,
        abandonedDeliveries: this.abandoned.get(message.attributes.messageId!)
      }
    )
  }

  async setAside(
    message: TransportMessage<InMemoryMessage>,
    delay: Milliseconds
  ): Promise<void> {
    this.setAsideFor.set(message.attributes.messageId!, delay)
    await super.deleteMessage(message)
    this.settled.emit('setAside', message)
  }

  async fail(
    message: TransportMessage<InMemoryMessage>,
    failure: MessageFailure
  ): Promise<void> {
    if (this.failsToDeadLetter) {
      this.settled.emit('failFailed')
      throw new Error('The dead letter queue is unavailable')
    }
    await super.fail(message, failure)
  }
}

describe('BusInstance abandoned messages', () => {
  let queue: AbandoningQueue
  let logger: ReturnType<typeof Mock.ofType<Logger>>
  let calls: string[]
  let bus: BusInstance

  const initialize = async (
    handle: (messageId: string) => Promise<void> | void,
    configure: (configuration: BusConfiguration) => BusConfiguration = c => c
  ) => {
    queue = new AbandoningQueue()
    logger = Mock.ofType<Logger>()
    calls = []
    bus = configure(
      Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(() => logger.object)
        .withTransport(queue)
        .withAbandonedMessageLimit(LIMIT)
        .withMiddleware({
          incoming: async (_context, next) => {
            calls.push('middleware')
            await next()
          }
        })
        .withRecoverability(() => {
          calls.push('policy')
          return deadLetter()
        })
        .withHandler(
          handlerFor(TestCommand, async (_command, { messageId }) => {
            calls.push('handler')
            await handle(messageId!)
          })
        )
    ).build()
    await bus.initialize()
  }

  const start = async (...options: Parameters<typeof initialize>) => {
    await initialize(...options)
    await bus.start()
  }

  const send = async (messageId: string, abandonedDeliveries: number) => {
    queue.abandoned.set(messageId, abandonedDeliveries)
    await bus.send(new TestCommand(), { messageId })
  }

  afterEach(async () => bus.dispose())

  describe('when a message was abandoned as often as the limit', () => {
    let failure: MessageFailure

    beforeEach(async () => {
      await start(() => undefined)
      const failed = once(queue.settled, 'failed')
      await send('poison', LIMIT)
      ;[, failure] = await failed
    })

    it('should not run middleware, handlers or the policy', () => {
      expect(calls).toEqual([])
    })

    it('should dead-letter it with why, without counting a failed attempt', () => {
      expect(failure).toMatchObject({
        failedAttempts: 0,
        messageId: 'poison',
        error: { name: 'MessageAbandoned' }
      })
      expect(failure.error.message).toContain(
        `${TestCommand.NAME} was delivered ${LIMIT} times in a row`
      )
    })
  })

  describe('when a message was abandoned as often as the limit and cannot be dead-lettered', () => {
    beforeEach(async () => {
      await start(() => undefined)
      queue.failsToDeadLetter = true
      const failFailed = once(queue.settled, 'failFailed')
      await send('poison', LIMIT)
      await failFailed
    })

    it('should leave it unsettled', async () => {
      await sleep(0)
      expect(queue.depth).toEqual(1)
      expect(queue.deadLetterQueueDepth).toEqual(0)
      expect(calls).toEqual([])
    })
  })

  describe('when a policy allows more failed attempts than the limit', () => {
    const attempts = 50

    beforeEach(async () => {
      await start(
        () => {
          throw new Error('Handler failed')
        },
        configuration =>
          configuration.withRecoverability(({ failedAttempts }) =>
            failedAttempts < attempts ? retry(0) : deadLetter()
          )
      )
      await send('failing', 0)
      await queue.idle()
    })

    it('should not cut it short', () => {
      expect(calls.filter(call => call === 'handler')).toHaveLength(attempts)
    })
  })

  describe('when a message was abandoned', () => {
    it.each([
      [1, 0],
      [2, 1]
    ])(
      'should, after %p times, log %p warnings with its name, id, count and the limit',
      async (abandonedDeliveries, warnings) => {
        await start(() => undefined)
        await send('abandoned', abandonedDeliveries)
        await queue.idle()
        logger.verify(
          l =>
            l.warn(
              It.is<string>(message => message.startsWith(ABANDONED_LOG)),
              It.isObjectWith({
                messageName: TestCommand.NAME,
                messageId: 'abandoned',
                abandonedDeliveries,
                limit: LIMIT
              })
            ),
          Times.exactly(warnings)
        )
      }
    )
  })

  describe('when several messages are on their last attempt at once', () => {
    const events = new EventEmitter()
    const handled: string[] = []

    beforeEach(async () => {
      await start(
        async messageId => {
          handled.push(messageId)
          events.emit('handling')
        },
        configuration => configuration.withConcurrency(5)
      )
      const handling = once(events, 'handling')
      await Promise.all(
        ['first', 'second', 'third'].map(async id => send(id, LIMIT - 1))
      )
      await handling
      await send('other', LIMIT - 2)
      await queue.idle()
    })

    it('should handle one, and set the others aside for longer than it waited', () => {
      expect(handled[0]).toEqual('first')
      expect([...queue.setAsideFor.keys()]).toEqual(['second', 'third'])
      for (const delay of queue.setAsideFor.values()) {
        expect(delay).toBeGreaterThanOrEqual(5_000)
        expect(delay).toBeLessThanOrEqual(10_000)
      }
    })

    it('should handle a message that has more attempts left', () => {
      expect(handled).toContain('other')
    })

    it('should only log a warning for the one it handles, as the others are delivered again', () => {
      const verifyWarnings = (messageId: string, times: Times) =>
        logger.verify(
          l =>
            l.warn(
              It.is<string>(message => message.startsWith(ABANDONED_LOG)),
              It.isObjectWith({ messageId })
            ),
          times
        )
      verifyWarnings('first', Times.once())
      verifyWarnings('second', Times.never())
      verifyWarnings('third', Times.never())
    })
  })

  describe.each<[string, () => void]>([
    ['was handled', () => undefined],
    [
      'failed',
      () => {
        throw new Error('Handler failed')
      }
    ]
  ])('when the last attempt of a message %s', (_outcome, handle) => {
    const handled: string[] = []

    beforeEach(async () => {
      handled.length = 0
      await start(messageId => {
        handled.push(messageId)
        handle()
      })
      await send('first', LIMIT - 1)
      await queue.idle()
      await send('second', LIMIT - 1)
      await queue.idle()
    })

    it('should give the next message its last attempt straight away', () => {
      expect(handled).toEqual(['first', 'second'])
      expect(queue.setAsideFor.size).toEqual(0)
    })
  })

  describe('when a receiver is given several messages on their last attempt', () => {
    const handled: string[] = []

    beforeEach(async () => {
      await initialize(
        messageId => {
          handled.push(messageId)
        },
        configuration =>
          configuration.withConcurrency(2).withReceiver({
            receive: async (messageIds: string[]) =>
              messageIds.map(messageId => ({
                id: messageId,
                domainMessage: new TestCommand(),
                raw: undefined,
                attributes: { messageId, attributes: {}, stickyAttributes: {} },
                failedAttempts: 0,
                abandonedDeliveries: LIMIT - 1
              }))
          })
      )
      await bus.receive(['first', 'second'])
    })

    it('should handle them all, since the host decides when it passes one on again', () => {
      expect(handled).toEqual(['first', 'second'])
      expect(queue.setAsideFor.size).toEqual(0)
    })
  })
})
