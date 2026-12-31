import { Message } from '@node-ts/bus-messages'
import { Mock } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import {
  OutgoingMessageDropped,
  OutgoingMessageDropReason
} from '../middleware'
import {
  TransactionContext,
  TransactionNotActive,
  TransactionRollbackReason,
  TransactionRolledBack
} from '../outbox'
import { deadLetter, retry } from '../recoverability'
import { testMessageTypes } from '../test'
import { TestCommand } from '../test/test-command'
import { TestEvent } from '../test/test-event'
import { InMemoryQueue } from '../transport'
import { InMemoryPersistence } from '../workflow'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'

const silentLogger = () => Mock.ofType<Logger>().object
const cause = new Error('Half of it failed')

/**
 * Sends a message, then fails in a way that its caller mustn't be able to ignore
 */
const doHalf = async (ctx: TransactionContext): Promise<void> => {
  await ctx.publish(new TestEvent('half'))
  await ctx.failTransaction!(cause)
  throw cause
}

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error
  )

describe('BusInstance failTransaction()', () => {
  const received: Message[] = []
  const failures: Error[] = []
  let numAttempts = 0
  let failAttempts = 0
  let dropped: unknown
  let queue: InMemoryQueue
  let sut: BusInstance

  beforeAll(async () => {
    queue = new InMemoryQueue()
    sut = Bus.configure()
      .withMessageTypes(testMessageTypes)
      .withLogger(silentLogger)
      .withTransport(queue)
      .withPersistence(new InMemoryPersistence())
      .withOutbox()
      .withRecoverability(({ error, failedAttempts }) => {
        failures.push(error as Error)
        return failedAttempts < 3 ? retry(0) : deadLetter()
      })
      .withMiddleware({
        outgoing: async ({ dispatched }, next) => {
          dispatched.catch((error: unknown) => {
            dropped = error
          })
          await next()
        }
      })
      .withHandler(
        handlerFor(TestCommand, async () => {
          numAttempts++
          await sut.transaction(async ctx =>
            numAttempts <= failAttempts
              ? doHalf(ctx).catch(() => undefined)
              : ctx.publish(new TestEvent('whole'))
          )
        }),
        handlerFor(TestEvent, async event => {
          received.push(event)
        })
      )
      .build()
    await sut.initialize()
    await sut.start()
  })

  afterAll(async () => sut.dispose())

  beforeEach(() => {
    received.length = 0
    failures.length = 0
    numAttempts = 0
    failAttempts = 0
    dropped = undefined
  })

  describe('when it is called, and the work catches the error and resolves', () => {
    let error: unknown

    beforeEach(async () => {
      error = await rejectionOf(
        sut.transaction(async ctx => {
          await ctx.publish(new TestEvent('other'))
          await doHalf(ctx).catch(() => undefined)
          return 'done'
        })
      )
      await queue.idle()
    })

    it('should reject with TransactionRolledBack, which says why', () => {
      expect(error).toBeInstanceOf(TransactionRolledBack)
      expect(error).toMatchObject({
        reason: TransactionRollbackReason.FailTransactionRequested,
        message: expect.stringContaining('failTransaction() was called'),
        cause
      })
    })

    it('should send nothing', () => {
      expect(received).toHaveLength(0)
    })

    it('should reject dispatched as transaction-work-failed', () => {
      expect(dropped).toBeInstanceOf(OutgoingMessageDropped)
      expect(dropped).toMatchObject({
        reason: OutgoingMessageDropReason.TransactionWorkFailed
      })
    })
  })

  describe('when it is called without a cause', () => {
    it('should reject with TransactionRolledBack', async () => {
      const error = await rejectionOf(
        sut.transaction(async ctx => ctx.failTransaction!())
      )
      expect(error).toBeInstanceOf(TransactionRolledBack)
      expect((error as Error).cause).toBeUndefined()
    })
  })

  describe('when it is called, and the work throws', () => {
    it('should reject with what the work threw', async () => {
      const error = new Error('Something else')
      await expect(
        sut.transaction(async ctx => {
          await ctx.failTransaction!(cause)
          throw error
        })
      ).rejects.toBe(error)
    })
  })

  describe('when it is called in work that joined another transaction()', () => {
    it('should roll back both', async () => {
      const error = await rejectionOf(
        sut.transaction(async ctx => {
          await ctx.publish(new TestEvent('outer'))
          await sut.transaction(async inner =>
            doHalf(inner).catch(() => undefined)
          )
        })
      )
      await queue.idle()
      expect(error).toBeInstanceOf(TransactionRolledBack)
      expect(received).toHaveLength(0)
    })
  })

  describe('when it is called in a handler', () => {
    beforeEach(async () => {
      failAttempts = 1
      await sut.send(new TestCommand())
      await queue.idle()
    })

    it('should have the message retried', () => {
      expect(numAttempts).toEqual(2)
      expect(failures).toHaveLength(1)
      expect(failures[0]).toBeInstanceOf(TransactionRolledBack)
    })

    it('should only keep what the retry did', () => {
      expect(received).toMatchObject([{ property1: 'whole' }])
    })
  })

  describe('when it is called once the transaction has been committed', () => {
    it('should throw TransactionNotActive', async () => {
      let late: TransactionContext
      await sut.transaction(async ctx => {
        late = ctx
      })
      await expect(late!.failTransaction!()).rejects.toBeInstanceOf(
        TransactionNotActive
      )
    })
  })

  describe('when it is called once the transaction has been rolled back', () => {
    it('should do nothing', async () => {
      let late: TransactionContext
      await rejectionOf(
        sut.transaction(async ctx => {
          late = ctx
          throw cause
        })
      )
      await expect(late!.failTransaction!()).resolves.toBeUndefined()
    })
  })
})
