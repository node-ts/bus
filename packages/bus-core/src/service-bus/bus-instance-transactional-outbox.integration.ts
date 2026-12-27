import { Event, Message, MessageAttributes } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { It, Mock, Times } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import {
  OutgoingMessageDropped,
  OutgoingMessageDropReason
} from '../middleware'
import { OutboxNotEnabled, OutboxNotSupported } from '../outbox'
import { OutgoingMessage } from '../outgoing-message'
import { deadLetter, MessageFailure, retry } from '../recoverability'
import { JsonSerializer } from '../serialization'
import {
  messageTypesFor,
  RecordingInMemoryQueue,
  testMessageTypes
} from '../test'
import { TestCommand } from '../test/test-command'
import { TestEvent } from '../test/test-event'
import {
  InMemoryQueue,
  ReturnAddressInvalid,
  TransportSendOptions
} from '../transport'
import { sleep } from '../util'
import {
  defineWorkflow,
  InMemoryPersistence,
  Persistence,
  PersistenceTransaction,
  WorkflowState
} from '../workflow'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'
import { InvalidOperation } from './error'

jest.setTimeout(20_000)

const silentLogger = () => Mock.ofType<Logger>().object

class OutboxWorkflowState extends WorkflowState {
  static NAME = 'OutboxWorkflowState'
  $name = OutboxWorkflowState.NAME
  started: boolean
}

class LookupWorkflowState extends WorkflowState {
  static NAME = 'LookupWorkflowState'
  $name = LookupWorkflowState.NAME
  value: string
}

const outboxMessageTypes = [
  testMessageTypes,
  messageTypesFor(OutboxWorkflowState)
]

/**
 * A persistence that stores workflow state but can't run transactions or store messages
 */
class WorkflowOnlyPersistence implements Persistence {
  prepare(): void {}
  async getWorkflowState(): Promise<never[]> {
    return []
  }
  async saveWorkflowState(): Promise<void> {}
}

/**
 * An in-memory persistence that counts how its transactions end, and can fail the next commit
 */
class CountingPersistence extends InMemoryPersistence {
  commits = 0
  rollbacks = 0
  failNextCommit = false

  async beginTransaction(): Promise<PersistenceTransaction> {
    const transaction = await super.beginTransaction()
    return {
      ...transaction,
      commit: async () => {
        if (this.failNextCommit) {
          this.failNextCommit = false
          await transaction.rollback()
          throw new Error('Commit failed')
        }
        await transaction.commit()
        this.commits++
      },
      rollback: async () => {
        await transaction.rollback()
        this.rollbacks++
      }
    }
  }

  /**
   * How many messages are left in the store, whenever they're due
   */
  async storedMessageCount(): Promise<number> {
    return (await this.storedMessages()).length
  }

  /**
   * The messages left in the store, whenever they're due
   */
  async storedMessages(): Promise<OutgoingMessage[]> {
    const farFuture = new Date(Date.now() + 24 * 60 * 60_000)
    const claim = async (replies: boolean) =>
      this.claimDueOutgoingMessages({
        replies,
        limit: 100,
        leaseMs: 60_000,
        maxLeaseMs: 60_000,
        now: farFuture
      })
    const claimed = [...(await claim(false)), ...(await claim(true))]
    await this.releaseOutgoingMessages(
      claimed.map(({ id, attempts }) => ({ id, attempts: attempts! }))
    )
    return claimed
  }
}

/**
 * A recording queue whose next publish fails, like a broker that's briefly unavailable
 */
class FailingPublishQueue extends RecordingInMemoryQueue {
  failNextPublish = true

  async publish<TEvent extends Event>(
    event: TEvent,
    messageOptions?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    if (this.failNextPublish) {
      this.failNextPublish = false
      throw new Error('Broker unavailable')
    }
    await super.publish(event, messageOptions, sendOptions)
  }
}

/**
 * A recording queue whose publish of a `TestEvent` of `hangs` only finishes once `finishPublish()` is called, like a
 * broker that stopped answering
 */
class HangingPublishQueue extends RecordingInMemoryQueue {
  finishPublish: () => void
  private readonly publishFinished = new Promise<void>(resolve => {
    this.finishPublish = resolve
  })

  async publish<TEvent extends Event>(
    event: TEvent,
    messageOptions?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    if ((event as unknown as TestEvent).property1 === 'hangs') {
      await this.publishFinished
    }
    await super.publish(event, messageOptions, sendOptions)
  }
}

/**
 * A recording queue that resolves an alias of a queue to its address, and doesn't send to any other. The broker is
 * always unavailable, so the replies it accepts stay stored.
 */
class ResolvingQueue extends RecordingInMemoryQueue {
  constructor(
    private readonly alias: string,
    private readonly address: string
  ) {
    super(() => undefined, { receiveTimeoutMs: 50 })
  }

  resolveReturnAddress(address: string): string {
    if (address !== this.alias && address !== this.address) {
      throw new ReturnAddressInvalid('ResolvingQueue', 'Use its alias.')
    }
    return this.address
  }

  async sendToAddress(address: string): Promise<void> {
    this.resolveReturnAddress(address)
    throw new Error('Broker unavailable')
  }
}

/**
 * A recording queue whose replies hang until `failReplies()` is called, like a service with no route to the address
 */
class HangingReplyQueue extends RecordingInMemoryQueue {
  failReplies: () => void
  private readonly repliesFail = new Promise<void>(resolve => {
    this.failReplies = resolve
  })

  constructor(
    onSend: (message: Message) => void,
    private readonly onReply: () => void
  ) {
    super(onSend)
  }

  async sendToAddress(): Promise<void> {
    this.onReply()
    await this.repliesFail
    throw new Error('No route to the address')
  }
}

/**
 * A queue whose first send of any kind fails, and that records what it sends after that
 */
class FailingFirstSendQueue extends InMemoryQueue {
  readonly sent: string[] = []
  private hasFailed = false

  async publish(): Promise<void> {
    this.sendUnlessFirst('publish')
  }

  async sendToAddress(): Promise<void> {
    this.sendUnlessFirst('reply')
  }

  private sendUnlessFirst(kind: string): void {
    if (!this.hasFailed) {
      this.hasFailed = true
      throw new Error('Broker unavailable')
    }
    this.sent.push(kind)
  }
}

/**
 * A queue that takes a while to send, and emits the kind of message when it starts sending one
 */
class SlowQueue extends InMemoryQueue {
  constructor(
    private readonly started: EventEmitter,
    private readonly finished: string[]
  ) {
    super()
  }

  async publish(): Promise<void> {
    await this.sendSlowly('publish')
  }

  async sendToAddress(): Promise<void> {
    await this.sendSlowly('reply')
  }

  private async sendSlowly(kind: string): Promise<void> {
    this.started.emit(kind)
    await sleep(300)
    this.finished.push(kind)
  }
}

/**
 * A serializer that can't convert a `TestEvent` of `unserializable`, like one with a circular reference
 */
class UnserializableEventSerializer extends JsonSerializer {
  toPlain<T extends object>(obj: T): object {
    if (obj instanceof TestEvent && obj.property1 === 'unserializable') {
      throw new TypeError('Converting circular structure to JSON')
    }
    return super.toPlain(obj)
  }
}

/**
 * How often the handler of `replyThenPublishBus` replies: more than the bus sends at once after a commit
 */
const REPLY_COUNT = 12

/**
 * What the handler of `replyThenPublishBus` publishes: more than the bus sends at once after a commit
 */
const PUBLISHED_AFTER_REPLY = Array.from(
  { length: 25 },
  (_, i) => `published-${i}`
)

/**
 * A bus whose handler replies `REPLY_COUNT` times, then publishes `PUBLISHED_AFTER_REPLY`. It has no dispatcher, so only what's sent
 * straight after the commit reaches the queue.
 */
const replyThenPublishBus = (
  queue: RecordingInMemoryQueue,
  persistence: Persistence
): BusInstance =>
  Bus.configure()
    .withMessageTypes(testMessageTypes)
    .withLogger(silentLogger)
    .withTransport(queue)
    .withPersistence(persistence)
    .withOutbox()
    .withDelayedDelivery({ dispatch: false })
    .withConcurrency(1)
    .withHandler(
      handlerFor(TestCommand, async (_m, _a, ctx) => {
        for (let i = 0; i < REPLY_COUNT; i++) {
          await ctx.reply(new TestEvent('reply'))
        }
        for (const value of PUBLISHED_AFTER_REPLY) {
          await ctx.publish(new TestEvent(value))
        }
      })
    )
    .build()

describe('BusInstance transactional outbox', () => {
  describe('when withOutbox() is configured with a persistence that has no transactions', () => {
    let error: unknown

    beforeAll(() => {
      try {
        Bus.configure()
          .withLogger(silentLogger)
          .withPersistence(new WorkflowOnlyPersistence())
          .withOutbox()
          .build()
      } catch (e) {
        error = e
      }
    })

    it('should throw OutboxNotSupported naming the persistence', () => {
      expect(error).toBeInstanceOf(OutboxNotSupported)
      expect((error as OutboxNotSupported).persistenceName).toEqual(
        'WorkflowOnlyPersistence'
      )
    })
  })

  describe('when the handlers of a message succeed', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const dispatched = Mock.ofType<(message: Message) => void>()
    const transactions: Record<string, unknown> = {}

    beforeAll(async () => {
      const queue = new RecordingInMemoryQueue(message =>
        dispatched.object(message)
      )
      bus = Bus.configure()
        .withMessageTypes(...outboxMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withOutbox()
        .withMiddleware({
          incoming: async (context, next) => {
            transactions.incoming = context.transaction
            await next()
          },
          handler: async (context, next) => {
            transactions[`${context.handlerName}Middleware`] =
              context.transaction
            await next()
          }
        })
        .withWorkflow(
          defineWorkflow(OutboxWorkflowState).startedBy(
            TestCommand,
            async (_message, _state, ctx) => {
              transactions.workflow = ctx.transaction
              await ctx.publish(new TestEvent('workflow'))
              return { started: true }
            }
          )
        )
        .withHandler(
          handlerFor(TestCommand, async function handler(_m, _a, ctx) {
            transactions.handler = ctx.transaction
            await ctx.publish(new TestEvent('handler'))
          })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const deleted = once(queue.settled, 'deleted')
      await bus.send(new TestCommand())
      await deleted
    })

    afterAll(async () => bus.dispose())

    it('should send what every handler sent', () => {
      dispatched.verify(
        d => d(It.isObjectWith<TestEvent>({ property1: 'handler' })),
        Times.once()
      )
      dispatched.verify(
        d => d(It.isObjectWith<TestEvent>({ property1: 'workflow' })),
        Times.once()
      )
    })

    it('should save the workflow state', () => {
      expect(persistence.length(OutboxWorkflowState)).toEqual(1)
    })

    it('should commit one transaction', () => {
      expect(persistence.commits).toEqual(1)
      expect(persistence.rollbacks).toEqual(0)
    })

    it('should give every handler and handler middleware the same transaction', () => {
      const {
        handler,
        handlerMiddleware,
        workflow,
        OutboxWorkflowStateMiddleware
      } = transactions
      expect(handler).toBeDefined()
      expect([
        handlerMiddleware,
        workflow,
        OutboxWorkflowStateMiddleware
      ]).toEqual([handler, handler, handler])
    })

    it('should not give incoming middleware the transaction', () => {
      expect(transactions.incoming).toBeUndefined()
    })

    it('should delete the messages from the store once they are sent', async () => {
      expect(await persistence.storedMessageCount()).toEqual(0)
    })
  })

  describe('when one handler of a message fails', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const dispatched = Mock.ofType<(message: Message) => void>()

    beforeAll(async () => {
      const queue = new RecordingInMemoryQueue(
        message => dispatched.object(message),
        { receiveTimeoutMs: 100 }
      )
      bus = Bus.configure()
        .withMessageTypes(...outboxMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withRecoverability(() => deadLetter())
        .withOutbox()
        .withWorkflow(
          defineWorkflow(OutboxWorkflowState).startedBy(TestCommand, () => ({
            started: true
          }))
        )
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            await ctx.publish(new TestEvent('sibling'))
          })
        )
        .withHandler(
          handlerFor(TestCommand, async () => {
            throw new Error('Handler failed')
          })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const failed = once(queue.settled, 'failed')
      await bus.send(new TestCommand())
      await failed
    })

    afterAll(async () => bus.dispose())

    it('should not send what the other handlers sent', () => {
      dispatched.verify(
        d => d(It.isObjectWith<Message>({ $name: TestEvent.NAME })),
        Times.never()
      )
    })

    it('should not save the workflow state', () => {
      expect(persistence.length(OutboxWorkflowState)).toEqual(0)
    })

    it('should roll the transaction back', () => {
      expect(persistence.commits).toEqual(0)
      expect(persistence.rollbacks).toEqual(1)
    })

    it('should store nothing', async () => {
      expect(await persistence.storedMessageCount()).toEqual(0)
    })
  })

  describe('when a handler calls failMessage()', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const dispatched = Mock.ofType<(message: Message) => void>()

    beforeAll(async () => {
      const queue = new RecordingInMemoryQueue(
        message => dispatched.object(message),
        { receiveTimeoutMs: 100 }
      )
      bus = Bus.configure()
        .withMessageTypes(...outboxMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withOutbox()
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            await ctx.publish(new TestEvent('failed'))
            await ctx.failMessage()
          })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const failed = once(queue.settled, 'failed')
      await bus.send(new TestCommand())
      await failed
    })

    afterAll(async () => bus.dispose())

    it('should not send what the handler sent', () => {
      dispatched.verify(
        d => d(It.isObjectWith<Message>({ $name: TestEvent.NAME })),
        Times.never()
      )
    })

    it('should roll the transaction back', () => {
      expect(persistence.commits).toEqual(0)
      expect(persistence.rollbacks).toEqual(1)
    })
  })

  describe('when a message fails to send after the transaction is committed', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const dispatched =
      Mock.ofType<
        (message: Message, attributes: MessageAttributes | undefined) => void
      >()
    const handled = Mock.ofType<() => void>()
    const returned = Mock.ofType<() => void>()
    let sentMessageId: string | undefined
    let dispatchOutcome: Promise<unknown> | undefined

    beforeAll(async () => {
      const events = new EventEmitter()
      const queue = new FailingPublishQueue((message, attributes) => {
        dispatched.object(message, attributes)
        if (message.$name === TestEvent.NAME) {
          events.emit('published')
        }
      })
      queue.settled.on('returned', () => returned.object())
      bus = Bus.configure()
        .withMessageTypes(...outboxMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withOutbox()
        .withMiddleware({
          outgoing: async (context, next) => {
            sentMessageId = context.attributes.messageId
            if (context.message.$name === TestEvent.NAME) {
              dispatchOutcome = context.dispatched.then(
                () => 'dispatched',
                (error: unknown) => error
              )
            }
            await next()
          }
        })
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            handled.object()
            await ctx.publish(new TestEvent('retried-by-dispatcher'))
          })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const published = once(events, 'published')
      await bus.send(new TestCommand())
      await published
    })

    afterAll(async () => bus.dispose())

    it('should still send it, from the store', () => {
      dispatched.verify(
        d =>
          d(
            It.isObjectWith<TestEvent>({ property1: 'retried-by-dispatcher' }),
            It.isObjectWith<MessageAttributes>({ messageId: sentMessageId })
          ),
        Times.once()
      )
    })

    it('should not handle the message again', () => {
      handled.verify(h => h(), Times.once())
      returned.verify(r => r(), Times.never())
    })

    it('should resolve its dispatched promise at the commit, since it is kept to send', async () => {
      expect(await dispatchOutcome).toEqual('dispatched')
    })

    it('should delete it from the store once it is sent', async () => {
      expect(await persistence.storedMessageCount()).toEqual(0)
    })
  })

  describe('when the transaction fails to commit', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const dispatched = Mock.ofType<(message: Message) => void>()
    const handled = Mock.ofType<() => void>()
    const returned = Mock.ofType<() => void>()
    const dispatchOutcomes: Promise<unknown>[] = []

    beforeAll(async () => {
      persistence.failNextCommit = true
      const queue = new RecordingInMemoryQueue(message =>
        dispatched.object(message)
      )
      queue.settled.on('returned', () => returned.object())
      bus = Bus.configure()
        .withMessageTypes(...outboxMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withRecoverability(({ failedAttempts }) =>
          failedAttempts < 2 ? retry(0) : deadLetter()
        )
        .withOutbox()
        .withMiddleware({
          outgoing: async (context, next) => {
            if (context.message.$name === TestEvent.NAME) {
              dispatchOutcomes.push(
                context.dispatched.then(
                  () => 'dispatched',
                  (error: unknown) => error
                )
              )
            }
            await next()
          }
        })
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            handled.object()
            await ctx.publish(new TestEvent('after-commit'))
          })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const deleted = once(queue.settled, 'deleted')
      await bus.send(new TestCommand())
      await deleted
    })

    it("should reject the failed attempt's dispatched as transaction-failed, and resolve the retry's", async () => {
      const [failedAttempt, retry] = await Promise.all(dispatchOutcomes)
      expect(failedAttempt).toBeInstanceOf(OutgoingMessageDropped)
      expect(failedAttempt).toMatchObject({
        reason: OutgoingMessageDropReason.TransactionFailed
      })
      expect(retry).toEqual('dispatched')
    })

    afterAll(async () => bus.dispose())

    it('should retry the message', () => {
      handled.verify(h => h(), Times.exactly(2))
      returned.verify(r => r(), Times.once())
    })

    it('should only send what the attempt that committed sent', () => {
      dispatched.verify(
        d => d(It.isObjectWith<TestEvent>({ property1: 'after-commit' })),
        Times.once()
      )
    })
  })

  describe('when a handler sends a message with deliverAfter', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const dispatched = Mock.ofType<(message: Message) => void>()
    let publishedBeforeDue: number

    beforeAll(async () => {
      const events = new EventEmitter()
      let published = 0
      const queue = new RecordingInMemoryQueue(message => {
        dispatched.object(message)
        if (message.$name === TestEvent.NAME) {
          published++
          events.emit('published')
        }
      })
      bus = Bus.configure()
        .withMessageTypes(...outboxMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withOutbox()
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            await ctx.publish(new TestEvent('delayed'), { deliverAfter: 300 })
          })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const deleted = once(queue.settled, 'deleted')
      const delayedPublished = once(events, 'published')
      await bus.send(new TestCommand())
      await deleted
      publishedBeforeDue = published
      await delayedPublished
    })

    afterAll(async () => bus.dispose())

    it('should not send it before it is due', () => {
      expect(publishedBeforeDue).toEqual(0)
    })

    it('should send it once it is due', () => {
      dispatched.verify(
        d => d(It.isObjectWith<TestEvent>({ property1: 'delayed' })),
        Times.once()
      )
    })
  })

  describe('when bus.transaction() is called', () => {
    describe('without withOutbox()', () => {
      let bus: BusInstance
      let error: unknown

      beforeAll(async () => {
        bus = Bus.configure().withLogger(silentLogger).build()
        await bus.initialize()
        error = await bus
          .transaction(async () => undefined)
          .catch((e: unknown) => e)
      })

      afterAll(async () => bus.dispose())

      it('should throw OutboxNotEnabled', () => {
        expect(error).toBeInstanceOf(OutboxNotEnabled)
      })
    })

    describe('before the bus is initialized', () => {
      let bus: BusInstance
      let error: unknown

      beforeAll(async () => {
        bus = Bus.configure()
          .withLogger(silentLogger)
          .withPersistence(new InMemoryPersistence())
          .withOutbox()
          .build()
        error = await bus
          .transaction(async () => undefined)
          .catch((e: unknown) => e)
      })

      afterAll(async () => bus.dispose())

      it('should throw InvalidOperation', () => {
        expect(error).toBeInstanceOf(InvalidOperation)
      })
    })

    describe('and the work resolves', () => {
      let bus: BusInstance
      const persistence = new CountingPersistence()
      const dispatched = Mock.ofType<(message: Message) => void>()
      let result: string
      let transaction: unknown

      beforeAll(async () => {
        bus = Bus.configure()
          .withLogger(silentLogger)
          .withTransport(
            new RecordingInMemoryQueue(message => dispatched.object(message))
          )
          .withPersistence(persistence)
          .withOutbox()
          .asSendOnly()
          .build()
        await bus.initialize()
        result = await bus.transaction(async ctx => {
          transaction = ctx.transaction
          await ctx.publish(new TestEvent('transaction'))
          dispatched.verify(d => d(It.isAny()), Times.never())
          return 'result'
        })
      })

      afterAll(async () => bus.dispose())

      it('should return what the work returned', () => {
        expect(result).toEqual('result')
      })

      it('should give the work the transaction', () => {
        expect(transaction).toBeDefined()
      })

      it('should commit the transaction', () => {
        expect(persistence.commits).toEqual(1)
      })

      it('should send what the work sent once it is committed', () => {
        dispatched.verify(
          d => d(It.isObjectWith<TestEvent>({ property1: 'transaction' })),
          Times.once()
        )
      })
    })

    describe('and the work throws', () => {
      let bus: BusInstance
      const persistence = new CountingPersistence()
      const dispatched = Mock.ofType<(message: Message) => void>()
      const workError = new Error('Work failed')
      let error: unknown

      beforeAll(async () => {
        bus = Bus.configure()
          .withLogger(silentLogger)
          .withTransport(
            new RecordingInMemoryQueue(message => dispatched.object(message))
          )
          .withPersistence(persistence)
          .withOutbox()
          .asSendOnly()
          .build()
        await bus.initialize()
        error = await bus
          .transaction(async ctx => {
            await ctx.publish(new TestEvent('rolled-back'))
            throw workError
          })
          .catch((e: unknown) => e)
      })

      afterAll(async () => bus.dispose())

      it('should throw the error of the work', () => {
        expect(error).toBe(workError)
      })

      it('should roll the transaction back', () => {
        expect(persistence.rollbacks).toEqual(1)
        expect(persistence.commits).toEqual(0)
      })

      it('should not send what the work sent', () => {
        dispatched.verify(d => d(It.isAny()), Times.never())
      })
    })

    describe('inside a handler', () => {
      let bus: BusInstance
      const persistence = new CountingPersistence()
      const dispatched = Mock.ofType<(message: Message) => void>()
      let handlerTransaction: unknown
      let workTransaction: unknown

      beforeAll(async () => {
        const queue = new RecordingInMemoryQueue(message =>
          dispatched.object(message)
        )
        bus = Bus.configure()
          .withMessageTypes(testMessageTypes)
          .withLogger(silentLogger)
          .withTransport(queue)
          .withPersistence(persistence)
          .withOutbox()
          .withHandler(
            handlerFor(TestCommand, async (_m, _a, ctx) => {
              handlerTransaction = ctx.transaction
              await bus.transaction(async transactionContext => {
                workTransaction = transactionContext.transaction
                await transactionContext.publish(new TestEvent('joined'))
              })
            })
          )
          .build()

        await bus.initialize()
        await bus.start()
        const deleted = once(queue.settled, 'deleted')
        await bus.send(new TestCommand())
        await deleted
      })

      afterAll(async () => bus.dispose())

      it("should run the work in the handler's transaction", () => {
        expect(workTransaction).toBeDefined()
        expect(workTransaction).toBe(handlerTransaction)
      })

      it('should commit it once, with the handler', () => {
        expect(persistence.commits).toEqual(1)
      })

      it('should send what the work sent', () => {
        dispatched.verify(
          d => d(It.isObjectWith<TestEvent>({ property1: 'joined' })),
          Times.once()
        )
      })
    })
  })

  describe('when the transport does not send to the return address of a request', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()

    beforeAll(async () => {
      const queue = new ResolvingQueue('orders', 'orders-address')
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withDelayedDelivery({ dispatch: false })
        .withOutbox()
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            await ctx.publish(new TestEvent('before-the-reply'))
            await ctx.reply(new TestEvent('reply'))
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
      const settled = Promise.race([
        once(queue.settled, 'failed'),
        once(queue.settled, 'deleted')
      ])
      await bus.send(new TestCommand(), { replyTo: 'http://internal.example' })
      await settled
    })

    afterAll(async () => bus.dispose())

    it('should roll the transaction back', () => {
      expect(persistence.commits).toEqual(0)
      expect(persistence.rollbacks).toEqual(1)
    })

    it('should store nothing', async () => {
      expect(await persistence.storedMessageCount()).toEqual(0)
    })
  })

  describe('when a reply is stored and the bus that sends it does not send to its address', () => {
    let bus: BusInstance
    let scheduler: BusInstance
    const persistence = new CountingPersistence()
    let storedByReplier: OutgoingMessage[]
    let storedAfterRejection: OutgoingMessage[]
    let rejection: { messageId?: string; messageName?: string } | undefined

    beforeAll(async () => {
      const queue = new ResolvingQueue('orders', 'orders-address')
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withDelayedDelivery({ dispatch: false })
        .withOutbox()
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) =>
            ctx.reply(new TestEvent('reply'))
          )
        )
        .build()
      await bus.initialize()
      await bus.start()
      const handled = once(queue.settled, 'deleted')
      await bus.send(new TestCommand(), { replyTo: 'orders' })
      await handled
      storedByReplier = await persistence.storedMessages()

      const logger = Mock.ofType<Logger>()
      const rejected = new Promise<void>(resolve => {
        logger
          .setup(l => l.error(It.isAnyString(), It.isAny()))
          .callback((_message: string, context: object) => {
            rejection = context
            resolve()
          })
      })
      scheduler = Bus.configure()
        .withLogger(() => logger.object)
        .withTransport(new ResolvingQueue('other', 'other-address'))
        .withPersistence(persistence)
        .asScheduler()
        .build()
      await scheduler.initialize()
      await scheduler.start()
      await rejected
      await scheduler.dispose()
      storedAfterRejection = await persistence.storedMessages()
    })

    afterAll(async () => bus.dispose())

    it('should store the address its transport resolved', () => {
      expect(storedByReplier.map(m => m.destination)).toEqual([
        'orders-address'
      ])
    })

    it('should log the rejected reply as an error', () => {
      expect(rejection).toMatchObject({
        messageId: storedByReplier[0].id,
        messageName: TestEvent.NAME
      })
    })

    it('should keep the reply with its destination', () => {
      expect(
        storedAfterRejection.map(({ id, destination }) => ({ id, destination }))
      ).toEqual([{ id: storedByReplier[0].id, destination: 'orders-address' }])
    })
  })

  describe('when a handler replies to a queue that does not exist, then sends', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const published: string[] = []
    let storedOnceHandled: OutgoingMessage[]

    beforeAll(async () => {
      const queue = new RecordingInMemoryQueue(message => {
        if (message instanceof TestEvent) {
          published.push(message.property1!)
        }
      })
      bus = replyThenPublishBus(queue, persistence)
      await bus.initialize()
      await bus.start()
      const handled = once(queue.settled, 'deleted')
      await bus.send(new TestCommand(), { replyTo: 'missing-queue' })
      await handled
      storedOnceHandled = await persistence.storedMessages()
    })

    afterAll(async () => bus.dispose())

    it('should send every other message straight after the commit', () => {
      expect(published.filter(value => value !== 'reply')).toEqual(
        PUBLISHED_AFTER_REPLY
      )
    })

    it('should try the replies last', () => {
      expect(published[published.length - 1]).toEqual('reply')
    })

    it('should keep the replies in the store', () => {
      expect(
        storedOnceHandled.map(({ kind, destination }) => ({
          kind,
          destination
        }))
      ).toEqual(
        Array.from({ length: REPLY_COUNT }, () => ({
          kind: 'reply',
          destination: 'missing-queue'
        }))
      )
    })
  })

  describe('when a handler sends replies that hang, then sends', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const publishedWhileRepliesHang: string[] = []
    // What the bus did after the commit, in order
    const steps: string[] = []
    let storedOnceHandled: OutgoingMessage[]

    beforeAll(async () => {
      const events = new EventEmitter()
      const queue = new HangingReplyQueue(
        message => {
          if (message instanceof TestEvent) {
            publishedWhileRepliesHang.push(message.property1!)
            if (
              publishedWhileRepliesHang.length === PUBLISHED_AFTER_REPLY.length
            ) {
              events.emit('all-published')
            }
          }
        },
        () => steps.push('reply')
      )
      const deleteMessages =
        persistence.deleteOutgoingMessages.bind(persistence)
      persistence.deleteOutgoingMessages = async ids => {
        await deleteMessages(ids)
        steps.push(`deleted ${ids.length}`)
      }
      bus = replyThenPublishBus(queue, persistence)
      await bus.initialize()
      await bus.start()
      const allPublished = once(events, 'all-published')
      const handled = once(queue.settled, 'deleted')
      await bus.send(new TestCommand(), { replyTo: 'unreachable-queue' })
      // The replies only stop hanging once everything else is published
      await allPublished
      queue.failReplies()
      await handled
      storedOnceHandled = await persistence.storedMessages()
    })

    afterAll(async () => bus.dispose())

    it('should send every other message while the replies hang', () => {
      expect(publishedWhileRepliesHang).toEqual(PUBLISHED_AFTER_REPLY)
    })

    it('should delete the messages it sent before it sends a reply, so they are not sent again if the process stops', () => {
      expect(steps.slice(0, 2)).toEqual([
        `deleted ${PUBLISHED_AFTER_REPLY.length}`,
        'reply'
      ])
    })

    it('should keep the replies in the store', () => {
      expect(storedOnceHandled.map(({ kind }) => kind)).toEqual(
        Array.from({ length: REPLY_COUNT }, () => 'reply')
      )
    })
  })

  describe('when a handler replies and sends, and a message that is not a reply fails to send', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    let storedOnceHandled: OutgoingMessage[]

    beforeAll(async () => {
      const queue = new FailingPublishQueue(() => undefined)
      bus = replyThenPublishBus(queue, persistence)
      await bus.initialize()
      await bus.start()
      const handled = once(queue.settled, 'deleted')
      await bus.send(new TestCommand())
      await handled
      storedOnceHandled = await persistence.storedMessages()
    })

    afterAll(async () => bus.dispose())

    it('should leave it, and what had not been sent yet, in the store', () => {
      const published = storedOnceHandled
        .filter(({ kind }) => kind === 'publish')
        .map(({ message }) => (message as TestEvent).property1)
      expect(published).toContain(PUBLISHED_AFTER_REPLY[0])
      expect(published).toContain(
        PUBLISHED_AFTER_REPLY[PUBLISHED_AFTER_REPLY.length - 1]
      )
    })

    it('should leave the replies in the store', () => {
      expect(
        storedOnceHandled.filter(({ kind }) => kind === 'reply')
      ).toHaveLength(REPLY_COUNT)
    })
  })

  describe('when a message fails to send after the commit, and a reply is left with it', () => {
    let queue: FailingFirstSendQueue
    let sentBeforeNextPoll: string[]

    // On the fake clock, which never reaches the dispatchers' next check of the store a second after they start
    beforeAll(async () => {
      jest.useFakeTimers()
      queue = new FailingFirstSendQueue()
      const bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(new InMemoryPersistence())
        .withOutbox()
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            await ctx.publish(new TestEvent('published'))
            await ctx.reply(new TestEvent('reply'))
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      await jest.advanceTimersByTimeAsync(900)
      sentBeforeNextPoll = [...queue.sent]
      const disposed = bus.dispose()
      await jest.advanceTimersByTimeAsync(30_000)
      await disposed
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    it('should send the message without waiting for the next check of the store', () => {
      expect(sentBeforeNextPoll).toContain('publish')
    })

    it('should send the reply without waiting for the next check of the store', () => {
      expect(sentBeforeNextPoll).toContain('reply')
    })
  })

  describe('when a delayed message committed in a transaction is due before the next check of the store', () => {
    let sentBeforeDue: number
    let sentBeforeNextPoll: number

    // On the fake clock, which never reaches the dispatchers' next check of the store a second after they start
    beforeAll(async () => {
      jest.useFakeTimers()
      const sent: Message[] = []
      const bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(silentLogger)
        .withTransport(
          new RecordingInMemoryQueue(message => sent.push(message))
        )
        .withPersistence(new InMemoryPersistence())
        .withOutbox()
        .withHandler(handlerFor(TestCommand, () => undefined))
        .build()
      await bus.initialize()
      await bus.start()
      // The first check of the store finds nothing
      await jest.advanceTimersByTimeAsync(100)
      await bus.transaction(async ctx =>
        ctx.publish(new TestEvent(), { deliverAfter: 500 })
      )
      await jest.advanceTimersByTimeAsync(400)
      sentBeforeDue = sent.length
      await jest.advanceTimersByTimeAsync(400)
      sentBeforeNextPoll = sent.length
      const disposed = bus.dispose()
      await jest.advanceTimersByTimeAsync(30_000)
      await disposed
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    it('should not send it before it is due', () => {
      expect(sentBeforeDue).toEqual(0)
    })

    it('should send it once it is due, without waiting for the next check', () => {
      expect(sentBeforeNextPoll).toEqual(1)
    })
  })

  describe('when a bus is disposed while a stored reply and another stored message are being sent', () => {
    const persistence = new CountingPersistence()
    const finished: string[] = []
    let finishedOnceDisposed: string[]

    beforeAll(async () => {
      const events = new EventEmitter()
      const queue = new SlowQueue(events, finished)
      await persistence.storeOutgoingMessages(
        (['reply', 'publish'] as const).map(kind => ({
          id: randomUUID(),
          kind,
          ...(kind === 'reply' ? { destination: 'requester-queue' } : {}),
          message: { ...new TestEvent(kind) },
          attributes: { attributes: {}, stickyAttributes: {} },
          headers: {},
          dueAt: new Date(0)
        }))
      )
      const bus = Bus.configure()
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .asScheduler()
        .build()
      await bus.initialize()
      const bothStarted = Promise.all([
        once(events, 'reply'),
        once(events, 'publish')
      ])
      await bus.start()
      await bothStarted
      await bus.dispose()
      finishedOnceDisposed = [...finished]
    })

    it('should wait for both to be sent', () => {
      expect(finishedOnceDisposed.sort()).toEqual(['publish', 'reply'])
    })

    it('should delete both', async () => {
      expect(await persistence.storedMessageCount()).toEqual(0)
    })
  })

  describe('when a stored reply has no destination', () => {
    let bus: BusInstance
    const replyId = randomUUID()
    let loggedError: object | undefined

    beforeAll(async () => {
      const persistence = new InMemoryPersistence()
      await persistence.storeOutgoingMessages([
        {
          id: replyId,
          kind: 'reply',
          message: { $name: TestEvent.NAME, $version: 1 },
          attributes: { attributes: {}, stickyAttributes: {} },
          headers: {},
          dueAt: new Date(0)
        }
      ])
      const logger = Mock.ofType<Logger>()
      const warned = new Promise<void>(resolve => {
        logger
          .setup(l => l.warn(It.isAnyString(), It.isAny()))
          .callback((_message: string, context?: { error?: object }) => {
            if (context?.error) {
              loggedError = context.error
              resolve()
            }
          })
      })
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(() => logger.object)
        .withTransport(new RecordingInMemoryQueue(() => undefined))
        .withPersistence(persistence)
        .withOutbox()
        .build()
      await bus.initialize()
      await bus.start()
      await warned
    })

    afterAll(async () => bus.dispose())

    it('should fail to send it with OutgoingMessageDestinationMissing', () => {
      expect(loggedError).toMatchObject({
        message: expect.stringContaining('has no destination') as string,
        messageId: replyId,
        messageName: TestEvent.NAME
      })
    })
  })

  describe("when a message the handlers sent can't be converted to store it", () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const dispatched = Mock.ofType<(message: Message) => void>()

    beforeAll(async () => {
      const queue = new RecordingInMemoryQueue(
        message => dispatched.object(message),
        { receiveTimeoutMs: 100 }
      )
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withSerializer(new UnserializableEventSerializer())
        .withRecoverability(() => deadLetter())
        .withOutbox()
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            await ctx.publish(new TestEvent('unserializable'))
          })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const failed = once(queue.settled, 'failed')
      await bus.send(new TestCommand())
      await failed
    })

    afterAll(async () => bus.dispose())

    it('should roll the transaction back rather than leave it open', () => {
      expect(persistence.rollbacks).toEqual(1)
      expect(persistence.commits).toEqual(0)
    })

    it('should send nothing', () => {
      dispatched.verify(
        d => d(It.isObjectWith<Message>({ $name: TestEvent.NAME })),
        Times.never()
      )
    })
  })

  describe('when work joined to a handler with bus.transaction() throws, and the handler catches the error', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const dispatched = Mock.ofType<(message: Message) => void>()
    let failure: MessageFailure
    let dispatchOutcome: Promise<unknown> | undefined

    beforeAll(async () => {
      const queue = new RecordingInMemoryQueue(
        message => dispatched.object(message),
        { receiveTimeoutMs: 100 }
      )
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withRecoverability(() => deadLetter())
        .withOutbox()
        .withMiddleware({
          outgoing: async (context, next) => {
            if (context.message.$name === TestEvent.NAME) {
              dispatchOutcome = context.dispatched.then(
                () => 'dispatched',
                (error: unknown) => error
              )
            }
            await next()
          }
        })
        .withHandler(
          handlerFor(TestCommand, async () => {
            await bus
              .transaction(async ctx => {
                await ctx.publish(new TestEvent('joined'))
                throw new Error('Work failed')
              })
              .catch(() => undefined)
          })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const failed = once(queue.settled, 'failed')
      await bus.send(new TestCommand())
      ;[, failure] = (await failed) as [unknown, MessageFailure]
    })

    afterAll(async () => bus.dispose())

    it("should reject the work's dispatched promise as transaction-work-failed", async () => {
      expect(await dispatchOutcome).toMatchObject({
        reason: OutgoingMessageDropReason.TransactionWorkFailed
      })
    })

    it('should fail the message with TransactionRolledBack', () => {
      expect(failure.error.message).toContain(
        'because work given to bus.transaction() inside it threw'
      )
    })

    it('should roll the transaction back', () => {
      expect(persistence.rollbacks).toEqual(1)
      expect(persistence.commits).toEqual(0)
    })

    it('should not send what the work sent', () => {
      dispatched.verify(
        d => d(It.isObjectWith<Message>({ $name: TestEvent.NAME })),
        Times.never()
      )
    })
  })

  describe('when a message takes too long to send after the transaction is committed', () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const handled = Mock.ofType<() => void>()
    let storedMessagesOnceHandled: number
    let storedMessagesOnceSent: number

    beforeAll(async () => {
      const queue = new HangingPublishQueue(() => undefined)
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withOutbox()
        .withDelayedDelivery({ dispatch: false })
        .withHandler(
          handlerFor(TestCommand, async (_m, _a, ctx) => {
            handled.object()
            await ctx.publish(new TestEvent('hangs'))
          })
        )
        .withConcurrency(1)
        .build()

      await bus.initialize()
      await bus.start()
      const deleted = once(queue.settled, 'deleted')
      await bus.send(new TestCommand())
      await deleted
      storedMessagesOnceHandled = await persistence.storedMessageCount()
      queue.finishPublish()
      await new Promise(resolve => setImmediate(resolve))
      storedMessagesOnceSent = await persistence.storedMessageCount()
    }, 30_000)

    afterAll(async () => bus.dispose())

    it('should stop waiting for it, and finish handling the message', () => {
      handled.verify(h => h(), Times.once())
    })

    it('should leave it in the store, to be sent again if it is never sent', () => {
      expect(storedMessagesOnceHandled).toEqual(1)
    })

    it('should delete it from the store if it is sent after all', () => {
      expect(storedMessagesOnceSent).toEqual(0)
    })
  })

  describe("when a workflow message's lookup has no value, in the message's transaction", () => {
    let bus: BusInstance
    const persistence = new CountingPersistence()
    const matched = Mock.ofType<() => void>()

    beforeAll(async () => {
      const queue = new RecordingInMemoryQueue(() => undefined)
      bus = Bus.configure()
        .withMessageTypes(
          testMessageTypes,
          messageTypesFor(LookupWorkflowState)
        )
        .withLogger(silentLogger)
        .withTransport(queue)
        .withPersistence(persistence)
        .withOutbox()
        .withWorkflow(
          defineWorkflow(LookupWorkflowState)
            // An empty mapped field, which an empty lookup value would match without the guard
            .startedBy(TestCommand, () => ({ value: '' }))
            .when(TestEvent, { lookup: () => '', mapsTo: 'value' }, () => {
              matched.object()
              return {}
            })
        )
        .build()

      await bus.initialize()
      await bus.start()
      const started = once(queue.settled, 'deleted')
      await bus.send(new TestCommand())
      await started
      const handled = once(queue.settled, 'deleted')
      await bus.publish(new TestEvent('empty-lookup'))
      await handled
    })

    afterAll(async () => bus.dispose())

    it('should match no workflow instance, even one whose mapped field is empty', () => {
      expect(persistence.length(LookupWorkflowState)).toEqual(1)
      matched.verify(m => m(), Times.never())
    })
  })
})
