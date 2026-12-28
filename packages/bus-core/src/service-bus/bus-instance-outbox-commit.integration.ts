import { Event, MessageAttributes } from '@node-ts/bus-messages'
import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { It, Mock, Times } from 'typemoq'
import { HandlerContext, handlerFor } from '../handler'
import { Logger } from '../logger'
import {
  BusMiddleware,
  OutgoingMessageDropped,
  OutgoingMessageDropReason
} from '../middleware'
import { OutgoingMessageClaim } from '../outgoing-message'
import { DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS } from '../outgoing-message/outgoing-message-dispatcher-options'
import { deadLetter, MessageHandlingFailure, retry } from '../recoverability'
import {
  RecordingInMemoryQueue,
  TestCommand,
  TestEvent,
  testMessageTypes
} from '../test'
import { InMemoryQueue, TransportSendOptions } from '../transport'
import { InMemoryPersistence, PersistenceTransaction } from '../workflow'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'

const { leaseMs, sendTimeoutMs } = DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS

type Step = 'begin' | 'commit' | 'rollback' | 'delete' | 'release'

/**
 * An in-memory persistence that records the steps of the outbox, and runs a hook at each, which can wait, or throw to
 * fail the step like a database that's unavailable. A transaction whose commit or rollback fails has still ended.
 */
class HookedPersistence extends InMemoryPersistence {
  readonly steps: Step[] = []
  readonly released: OutgoingMessageClaim[] = []

  constructor(
    private readonly hooks: Partial<Record<Step, () => void | Promise<void>>>
  ) {
    super()
  }

  async beginTransaction(): Promise<PersistenceTransaction> {
    await this.step('begin')
    const transaction = await super.beginTransaction()
    return {
      ...transaction,
      commit: async () => {
        try {
          await this.step('commit')
        } catch (error) {
          await transaction.rollback()
          throw error
        }
        await transaction.commit()
      },
      rollback: async () => {
        try {
          await this.step('rollback')
        } finally {
          await transaction.rollback()
        }
      }
    }
  }

  async deleteOutgoingMessages(ids: string[]): Promise<void> {
    await this.step('delete')
    await super.deleteOutgoingMessages(ids)
  }

  async releaseOutgoingMessages(claims: OutgoingMessageClaim[]): Promise<void> {
    this.released.push(...claims)
    await this.step('release')
    await super.releaseOutgoingMessages(claims)
  }

  /**
   * Claims the messages, other than replies, that could be claimed at a time
   */
  async claimableAt(time: number): Promise<string[]> {
    const claimed = await this.claimDueOutgoingMessages({
      replies: false,
      limit: 100,
      leaseMs,
      maxLeaseMs: leaseMs,
      now: new Date(time)
    })
    return claimed.map(({ id }) => id)
  }

  private async step(step: Step): Promise<void> {
    this.steps.push(step)
    await this.hooks[step]?.()
  }
}

/**
 * A queue that calls `onPublish` with the id of each event it's asked to publish, which can wait, or throw to fail it
 */
class HookedQueue extends RecordingInMemoryQueue {
  /**
   * How each received message was settled, in order
   */
  readonly settlements: string[] = []

  constructor(
    private readonly onPublish: (messageId: string) => void | Promise<void>
  ) {
    super(() => undefined, { receiveTimeoutMs: 50 })
    for (const settlement of ['deleted', 'returned', 'failed']) {
      this.settled.on(settlement, () => this.settlements.push(settlement))
    }
  }

  async publish<TEvent extends Event>(
    event: TEvent,
    messageOptions?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.onPublish(messageOptions!.messageId!)
    await super.publish(event, messageOptions, sendOptions)
  }
}

/**
 * Initializes a bus with `withOutbox()` that sends nothing it finds in its store, so only what's sent straight after a
 * commit reaches the queue
 */
const initializeBus = async (
  persistence: InMemoryPersistence,
  queue: InMemoryQueue,
  logger: Logger = Mock.ofType<Logger>().object,
  middleware: BusMiddleware = {}
): Promise<BusInstance> => {
  const bus = Bus.configure()
    .withLogger(() => logger)
    .withTransport(queue)
    .withPersistence(persistence)
    .withOutbox()
    .withDelayedDelivery({ dispatch: false })
    .withMiddleware(middleware)
    .build()
  await bus.initialize()
  return bus
}

/**
 * Starts a bus with `withOutbox()` that handles `TestCommand` with `handler`, and retries it once. It sends nothing it
 * finds in its store.
 */
const startHandlingBus = async (
  persistence: InMemoryPersistence,
  queue: InMemoryQueue,
  handler: (ctx: HandlerContext) => Promise<void>,
  logger: Logger = Mock.ofType<Logger>().object,
  onFailure: (failure: MessageHandlingFailure) => void = () => undefined
): Promise<BusInstance> => {
  const bus = Bus.configure()
    .withMessageTypes(testMessageTypes)
    .withLogger(() => logger)
    .withTransport(queue)
    .withPersistence(persistence)
    .withOutbox()
    .withDelayedDelivery({ dispatch: false })
    .withConcurrency(1)
    .withRecoverability(failure => {
      onFailure(failure)
      return failure.failedAttempts < 2 ? retry(0) : deadLetter()
    })
    .withHandler(
      handlerFor(TestCommand, async (_command, _attributes, ctx) =>
        handler(ctx)
      )
    )
    .build()
  await bus.initialize()
  await bus.start()
  return bus
}

/**
 * Sends a `TestCommand`, and waits until it's been deleted or dead-lettered and the bus has finished with it
 */
const handleCommand = async (
  bus: BusInstance,
  queue: HookedQueue
): Promise<void> => {
  const settled = Promise.race([
    once(queue.settled, 'deleted'),
    once(queue.settled, 'failed')
  ])
  await bus.send(new TestCommand())
  await settled
  await bus.stop()
}

/**
 * Creates a persistence that another bus, which is never started, uses too
 */
const sharedPersistence = (): InMemoryPersistence => {
  const persistence = new InMemoryPersistence()
  Bus.configure()
    .withLogger(() => Mock.ofType<Logger>().object)
    .withPersistence(persistence)
    .build()
  return persistence
}

const failWith = (message: string) => () => {
  throw new Error(message)
}

const errorOf = async (action: Promise<unknown>): Promise<unknown> =>
  action.then(
    () => undefined,
    (error: unknown) => error
  )

describe('BusInstance outbox commit', () => {
  describe('when the transaction fails to commit', () => {
    const persistence = new HookedPersistence({
      commit: failWith('Commit failed')
    })
    const published = Mock.ofType<(messageId: string) => void>()
    let bus: BusInstance
    let error: unknown

    beforeAll(async () => {
      bus = await initializeBus(
        persistence,
        new HookedQueue(id => published.object(id))
      )
      error = await errorOf(
        bus.transaction(async ctx => ctx.publish(new TestEvent()))
      )
    })

    afterAll(async () => bus.dispose())

    it('should reject with the error of the commit', () => {
      expect(error).toEqual(new Error('Commit failed'))
    })

    it('should not roll back the transaction, since the commit ended it', () => {
      expect(persistence.steps).toEqual(['begin', 'commit'])
    })

    it('should send nothing', () => {
      published.verify(p => p(It.isAny()), Times.never())
    })
  })

  describe('when a handler fails and the transaction fails to roll back', () => {
    const logger = Mock.ofType<Logger>()
    const persistence = new HookedPersistence({
      rollback: failWith('Rollback failed')
    })
    const errors: unknown[] = []
    let bus: BusInstance

    beforeAll(async () => {
      const queue = new HookedQueue(() => undefined)
      bus = await startHandlingBus(
        persistence,
        queue,
        async () => {
          throw new Error('Handler failed')
        },
        logger.object,
        ({ error }) => errors.push(error)
      )
      await handleCommand(bus, queue)
    })

    afterAll(async () => bus.dispose())

    it('should fail the message with the error of the handler', () => {
      expect(errors).toHaveLength(2)
      errors.forEach(error =>
        expect(error).toMatchObject({
          rejections: [new Error('Handler failed')]
        })
      )
    })

    it('should log each failed rollback, and try each once', () => {
      expect(persistence.steps).toEqual([
        'begin',
        'rollback',
        'begin',
        'rollback'
      ])
      logger.verify(
        l =>
          l.error(
            'Failed to roll back a transaction',
            It.is<{ error: Error }>(
              ({ error }) => error.message === 'Rollback failed'
            )
          ),
        Times.exactly(2)
      )
    })
  })

  describe('when a transaction cannot be begun', () => {
    const errors: unknown[] = []
    const handled = Mock.ofType<() => void>()
    const worked = Mock.ofType<() => void>()
    const queue = new HookedQueue(() => undefined)
    let bus: BusInstance
    let transactionError: unknown

    beforeAll(async () => {
      let isAvailable = false
      const persistence = new HookedPersistence({
        begin: () => {
          if (!isAvailable) {
            throw new Error('Database unavailable')
          }
        }
      })
      bus = await startHandlingBus(
        persistence,
        queue,
        async () => handled.object(),
        undefined,
        ({ error }) => {
          errors.push(error)
          isAvailable = true
        }
      )
      transactionError = await errorOf(
        bus.transaction(async () => worked.object())
      )
      await handleCommand(bus, queue)
    })

    afterAll(async () => bus.dispose())

    it('should fail the message with the error, and retry it', () => {
      expect(errors).toEqual([new Error('Database unavailable')])
      expect(queue.settlements).toEqual(['returned', 'deleted'])
    })

    it('should only run the handler on the retry', () => {
      handled.verify(h => h(), Times.once())
    })

    it('should reject bus.transaction() with the error, without running its work', () => {
      expect(transactionError).toEqual(new Error('Database unavailable'))
      worked.verify(w => w(), Times.never())
    })
  })

  describe('when a message that was sent after the commit cannot be deleted from the store', () => {
    const logger = Mock.ofType<Logger>()
    const handled = Mock.ofType<() => void>()
    const published = Mock.ofType<(messageId: string) => void>()
    const queue = new HookedQueue(id => published.object(id))
    let bus: BusInstance

    beforeAll(async () => {
      bus = await startHandlingBus(
        new HookedPersistence({ delete: failWith('Delete failed') }),
        queue,
        async ctx => {
          handled.object()
          await ctx.publish(new TestEvent(), { messageId: 'sent' })
        },
        logger.object
      )
      await handleCommand(bus, queue)
    })

    afterAll(async () => bus.dispose())

    it('should log it', () => {
      logger.verify(
        l =>
          l.error(
            'Failed to delete messages from the outbox once they were sent. They will be sent again when their lease ends.',
            It.is<{ numMessages: number; error: Error }>(
              ({ numMessages, error }) =>
                numMessages === 1 && error.message === 'Delete failed'
            )
          ),
        Times.once()
      )
    })

    it('should not fail the message being handled, since its work is committed', () => {
      expect(queue.settlements).toEqual(['deleted'])
      handled.verify(h => h(), Times.once())
      published.verify(p => p('sent'), Times.once())
    })
  })

  describe('when a message that failed to send after the commit cannot be released', () => {
    const logger = Mock.ofType<Logger>()
    const handled = Mock.ofType<() => void>()
    const persistence = new HookedPersistence({
      release: failWith('Release failed')
    })
    const queue = new HookedQueue(failWith('Broker unavailable'))
    let bus: BusInstance

    beforeAll(async () => {
      bus = await startHandlingBus(
        persistence,
        queue,
        async ctx => {
          handled.object()
          await ctx.publish(new TestEvent(), { messageId: 'not-sent' })
        },
        logger.object
      )
      await handleCommand(bus, queue)
    })

    afterAll(async () => bus.dispose())

    it('should not fail the message being handled, since its work is committed', () => {
      expect(queue.settlements).toEqual(['deleted'])
      handled.verify(h => h(), Times.once())
    })

    it('should warn that the message was committed but not sent', () => {
      logger.verify(
        l =>
          l.warn(
            'Messages were committed to the outbox but not sent straight away. They stay in the outbox, and a started bus that uses the same persistence sends them.',
            It.is<{
              numMessages: number
              timedOutIds: string[]
              error: Error
            }>(
              ({ numMessages, timedOutIds, error }) =>
                numMessages === 1 &&
                timedOutIds.length === 0 &&
                error.message === 'Broker unavailable'
            )
          ),
        Times.once()
      )
    })

    it('should log that it could not be released', () => {
      expect(persistence.released).toEqual([{ id: 'not-sent', attempts: 0 }])
      logger.verify(
        l =>
          l.debug(
            'Failed to release messages that were not sent from the outbox. They will be claimable when their lease ends.',
            It.is<{ numMessages: number; error: Error }>(
              ({ numMessages, error }) =>
                numMessages === 1 && error.message === 'Release failed'
            )
          ),
        Times.once()
      )
    })

    it('should keep it in the store, to be claimed once its lease ends', async () => {
      expect(await persistence.claimableAt(Date.now() + leaseMs)).toEqual([
        'not-sent'
      ])
    })
  })

  describe('when a message hangs and another fails to send after the commit', () => {
    const logger = Mock.ofType<Logger>()
    const persistence = new HookedPersistence({})
    let bus: BusInstance
    let claimableBeforeLeaseEnds: string[]
    let claimableOnceLeaseEnds: string[]

    beforeAll(async () => {
      jest.useFakeTimers()
      const isHanging = Promise.withResolvers<void>()
      bus = await initializeBus(
        persistence,
        new HookedQueue(async id => {
          if (id === 'refused') {
            throw new Error('Refused')
          }
          isHanging.resolve()
          await new Promise(() => undefined)
        }),
        logger.object
      )
      const leaseEndsAt = Date.now() + leaseMs
      const transaction = bus.transaction(async ctx => {
        await ctx.publish(new TestEvent(), { messageId: 'refused' })
        await ctx.publish(new TestEvent(), { messageId: 'hung' })
      })
      await isHanging.promise
      await jest.advanceTimersByTimeAsync(sendTimeoutMs)
      await transaction
      claimableBeforeLeaseEnds = await persistence.claimableAt(leaseEndsAt - 1)
      claimableOnceLeaseEnds = await persistence.claimableAt(leaseEndsAt)
    })

    afterAll(async () => {
      jest.useRealTimers()
      await bus.dispose()
    })

    it('should only release the one that failed, since the other may still be sent', () => {
      expect(persistence.released).toEqual([{ id: 'refused', attempts: 0 }])
    })

    it('should not let the one that hangs be claimed until its lease ends', () => {
      expect(claimableBeforeLeaseEnds).toEqual(['refused'])
      expect(claimableOnceLeaseEnds).toEqual(['hung'])
    })

    it('should warn that neither was sent, naming the one that timed out', () => {
      logger.verify(
        l =>
          l.warn(
            'Messages were committed to the outbox but not sent straight away. They stay in the outbox, and a started bus that uses the same persistence sends them.',
            It.is<{ numMessages: number; timedOutIds: string[] }>(
              ({ numMessages, timedOutIds }) =>
                numMessages === 2 &&
                timedOutIds.length === 1 &&
                timedOutIds[0] === 'hung'
            )
          ),
        Times.once()
      )
    })
  })

  describe('when the lease of committed messages is nearly over before they are all sent', () => {
    const persistence = new HookedPersistence({})
    const published: string[] = []
    // One more than the bus sends at once, so the last waits for another to be sent
    const messageIds = Array.from({ length: 11 }, (_, i) => `message-${i}`)
    const lastId = messageIds.at(-1)!
    let bus: BusInstance

    beforeAll(async () => {
      jest.useFakeTimers()
      bus = await initializeBus(
        persistence,
        new HookedQueue(id => {
          published.push(id)
          // Leaves less of the lease than another send may take
          jest.setSystemTime(Date.now() + leaseMs - sendTimeoutMs + 1)
        })
      )
      await bus.transaction(async ctx => {
        for (const messageId of messageIds) {
          await ctx.publish(new TestEvent(), { messageId })
        }
      })
    })

    afterAll(async () => {
      jest.useRealTimers()
      await bus.dispose()
    })

    it('should start no more sends', () => {
      expect(published).toContain(messageIds[0])
      expect(published).not.toContain(lastId)
    })

    it('should release the ones it did not send, so a started bus sends them', () => {
      expect(persistence.released).toContainEqual({ id: lastId, attempts: 0 })
      expect(
        [...published, ...persistence.released.map(({ id }) => id)].sort()
      ).toEqual([...messageIds].sort())
    })
  })

  describe('when outgoing middleware calls next() in an async context of its own', () => {
    const contexts: Record<string, string | undefined> = {}
    let bus: BusInstance

    beforeAll(async () => {
      const span = new AsyncLocalStorage<string>()
      bus = await initializeBus(
        new InMemoryPersistence(),
        new HookedQueue(id => {
          contexts[id] = span.getStore()
        }),
        undefined,
        {
          outgoing: async ({ attributes }, next) =>
            span.run(`span of ${attributes.messageId}`, next)
        }
      )
      await bus.transaction(async ctx => {
        await ctx.publish(new TestEvent(), { messageId: 'first' })
        await ctx.publish(new TestEvent(), { messageId: 'second' })
      })
    })

    afterAll(async () => bus.dispose())

    it('should send each committed message in the context of its own next()', () => {
      expect(contexts).toEqual({
        first: 'span of first',
        second: 'span of second'
      })
    })
  })

  describe('when a message is sent while the transaction is being committed', () => {
    const steps: string[] = []
    let bus: BusInstance

    beforeAll(async () => {
      const isCommitting = Promise.withResolvers<void>()
      let lateSend: Promise<void> | undefined
      bus = await initializeBus(
        new HookedPersistence({
          commit: async () => {
            isCommitting.resolve()
            await lateSend
            steps.push('committed')
          }
        }),
        new HookedQueue(id => {
          steps.push(`published ${id}`)
        })
      )
      await bus.transaction(async ctx => {
        await ctx.publish(new TestEvent(), { messageId: 'in-time' })
        // Not awaited by the work, like a send a handler forgot to await
        lateSend = isCommitting.promise.then(async () =>
          ctx.publish(new TestEvent(), { messageId: 'late' })
        )
      })
    })

    afterAll(async () => bus.dispose())

    it('should send it straight away, since the outbox closed before the commit', () => {
      expect(steps).toEqual([
        'published late',
        'committed',
        'published in-time'
      ])
    })
  })

  describe('when messages are sent with a messageId that is already in the outbox or the store', () => {
    const logger = Mock.ofType<Logger>()
    const published: string[] = []
    let bus: BusInstance
    let outcomes: PromiseSettledResult<void>[]

    beforeAll(async () => {
      const dispatched: Promise<void>[] = []
      bus = await initializeBus(
        // Shared with a bus that would send it, or the delayed message would be refused
        sharedPersistence(),
        new HookedQueue(id => {
          published.push(id)
        }),
        logger.object,
        {
          outgoing: async (context, next) => {
            dispatched.push(context.dispatched)
            await next()
          }
        }
      )
      await bus.publish(new TestEvent(), {
        messageId: 'stored',
        deliverAfter: 60_000
      })
      await bus.transaction(async ctx => {
        await ctx.publish(new TestEvent(), { messageId: 'repeated' })
        await ctx.publish(new TestEvent(), { messageId: 'repeated' })
        await ctx.publish(new TestEvent(), { messageId: 'stored' })
        await ctx.publish(new TestEvent(), { messageId: 'unique' })
      })
      outcomes = (await Promise.allSettled(dispatched)).slice(1)
    })

    afterAll(async () => bus.dispose())

    it('should send each id once', () => {
      expect(published).toEqual(['repeated', 'unique'])
    })

    it('should reject dispatched as a duplicate for the copies', () => {
      const duplicate = {
        status: 'rejected',
        reason: new OutgoingMessageDropped(
          TestEvent.NAME,
          OutgoingMessageDropReason.Duplicate
        )
      }
      const sent = { status: 'fulfilled', value: undefined }
      expect(outcomes).toEqual([sent, duplicate, duplicate, sent])
    })

    it('should warn once, naming both ids', () => {
      logger.verify(
        l =>
          l.warn(
            'Messages were not stored in the outbox, because messages with the same messageId are already stored. Give each message its own messageId.',
            It.isObjectWith({ duplicateIds: ['repeated', 'stored'] })
          ),
        Times.once()
      )
    })
  })

  describe('when a bus with withOutbox() and a non-durable persistence does not dispatch', () => {
    const warning =
      "Messages committed to the outbox that fail to send straight away are left in InMemoryPersistence for a started bus to send, but this bus doesn't send them (it's send-only, has a receiver or has dispatching turned off), and InMemoryPersistence isn't durable or used by another bus in this process, so they'd be lost. Use a durable persistence, such as PostgresPersistence from @node-ts/bus-postgres, that a started bus also uses."

    it.each<[string, () => InMemoryPersistence, Times]>([
      [
        'warn when no other bus uses the persistence',
        () => new InMemoryPersistence(),
        Times.once()
      ],
      [
        'not warn when another bus uses the persistence',
        () => sharedPersistence(),
        Times.never()
      ]
    ])('should %s', async (_, createPersistence, times) => {
      const logger = Mock.ofType<Logger>()
      const bus = await initializeBus(
        createPersistence(),
        new InMemoryQueue(),
        logger.object
      )
      await bus.dispose()
      logger.verify(
        l =>
          l.warn(
            warning,
            It.isObjectWith({ persistence: 'InMemoryPersistence' })
          ),
        times
      )
    })
  })
})
