import {
  Bus,
  BusInstance,
  deadLetter,
  HandlerContext,
  handlerFor,
  InMemoryQueue,
  Logger,
  retry
} from '@node-ts/bus-core'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Pool, PoolClient } from 'pg'
import { IMock, It, Mock, Times } from 'typemoq'
import {
  messageTypes,
  RunTask,
  TaskRan,
  TestCommand,
  TestWorkflow,
  TestWorkflowState
} from '../test'
import { PostgresPersistence } from './postgres-persistence'
import { postgresTransaction } from './postgres-transaction'

jest.setTimeout(20_000)

const schemaName = 'outbox_ended_early'
const connection = {
  connectionString:
    process.env.POSTGRES_URL ||
    'postgres://postgres:password@localhost:6432/postgres'
}
const writesTable = `"${schemaName}"."writes"`
const ENDED_EARLY = /transaction was ended before the bus did so/

/**
 * What a handler does with the transaction, given how many times it has been called for the message
 */
type Work = (
  ctx: Pick<HandlerContext, 'transaction'>,
  attempt: number
) => Promise<void>

/**
 * A pool whose clients can't tell whether a transaction is open, as with an older `pg`, or `pg-native`
 */
const poolWithoutStatus = (
  getTransactionStatus: PoolClient['getTransactionStatus'] | undefined
): Pool => {
  const pool = new Pool(connection)
  pool.on('connect', client =>
    Object.assign(client, {
      getTransactionStatus
    })
  )
  return pool
}

describe('PostgresPersistence', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = new Pool(connection)
    await pool.query(`drop schema if exists "${schemaName}" cascade`)
    await pool.query(`create schema "${schemaName}"`)
    await pool.query(`create table ${writesTable} (value text not null)`)
  })

  afterAll(async () => {
    await pool.query(`drop schema if exists "${schemaName}" cascade`)
    await pool.end()
  })

  /**
   * Counts what handlers wrote for a message
   */
  const countWrites = async (value: string): Promise<number> => {
    const { rows } = await pool.query<{ count: number }>(
      `select count(*)::int as count from ${writesTable} where value = $1`,
      [value]
    )
    return rows[0].count
  }

  /**
   * Runs a bus whose handler writes a row, publishes an event, then does some work of the test's
   */
  const createHarness = (persistencePool?: Pool) => {
    const works = new Map<string, Work>()
    const attempts = new Map<string, number>()
    const published: string[] = []
    const events = new EventEmitter()
    const queue = new InMemoryQueue({ receiveTimeoutMs: 100 })
    const logger: IMock<Logger> = Mock.ofType<Logger>()

    const work = async (
      value: string,
      ctx: Pick<HandlerContext, 'transaction'>
    ): Promise<void> => {
      const attempt = (attempts.get(value) ?? 0) + 1
      attempts.set(value, attempt)
      await postgresTransaction(ctx).query(
        `insert into ${writesTable} (value) values ($1)`,
        [value]
      )
      await works.get(value)?.(ctx, attempt)
    }

    const bus: BusInstance = Bus.configure()
      .withMessageTypes(messageTypes)
      .withLogger(() => logger.object)
      .withTransport(queue)
      .withPersistence(
        new PostgresPersistence({ connection, schemaName }, persistencePool)
      )
      .withOutbox()
      .withConcurrency(2)
      .withRecoverability(({ failedAttempts }) =>
        failedAttempts < 3 ? retry(0) : deadLetter()
      )
      .withHandler(
        handlerFor(RunTask, async ({ value }, _attributes, ctx) => {
          await ctx.publish(new TaskRan(value))
          await work(value, ctx)
        }),
        handlerFor(TaskRan, ({ value }) => {
          published.push(value)
        }),
        // Runs next to the workflow that the same command starts
        handlerFor(TestCommand, async ({ property1 }, _attributes, ctx) =>
          work(`command-${property1}`, ctx)
        )
      )
      .withWorkflow(TestWorkflow)
      .withMiddleware({
        incoming: async ({ attributes }, next) => {
          await next()
          events.emit(`handled-${attributes.messageId}`)
        }
      })
      .withAutoProvision()
      .build()

    return {
      bus,
      queue,
      events,
      published,
      attempts,
      logger,
      start: async () => {
        await bus.initialize()
        await bus.start()
      },
      /**
       * Sends a command whose handler does `workOfMessage`, and waits until it's settled for good
       */
      run: async (workOfMessage: Work): Promise<string> => {
        const value = randomUUID()
        works.set(value, workOfMessage)
        await bus.send(new RunTask(value), { messageId: value })
        await queue.idle()
        return value
      },
      setWork: (value: string, workOfMessage: Work) =>
        works.set(value, workOfMessage),
      verifyLogged: (value: string, times: Times) =>
        logger.verify(
          l =>
            l.error(
              It.is<string>(message => ENDED_EARLY.test(message)),
              It.is<Record<string, unknown>>(
                context =>
                  context.messageId === value &&
                  context.messageName === RunTask.NAME
              )
            ),
          times
        )
    }
  }

  type Harness = ReturnType<typeof createHarness>

  const failFirst = (attempt: number): void => {
    if (attempt === 1) {
      throw new Error('Handler failed')
    }
  }

  const itShouldRetryIt = (
    get: () => { harness: Harness; value: string }
  ): void => {
    it('should retry the message', () => {
      const { harness, value } = get()
      expect(harness.attempts.get(value)).toEqual(2)
    })

    it('should send its event once', () => {
      const { harness, value } = get()
      expect(harness.published.filter(v => v === value)).toHaveLength(1)
    })

    it('should not dead-letter it', () => {
      expect(get().harness.queue.deadLetterQueueDepth).toEqual(0)
    })
  }

  describe('when a handler uses the transaction', () => {
    const harness = createHarness()

    beforeAll(harness.start)
    afterAll(async () => harness.bus.dispose())

    describe('and leaves ending it to the bus', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (_ctx, attempt) => failFirst(attempt))
      })

      itShouldRetryIt(() => ({ harness, value }))

      it('should keep only what the retry wrote', async () => {
        expect(await countWrites(value)).toEqual(1)
      })

      it('should log nothing', () => {
        harness.verifyLogged(value, Times.never())
      })
    })

    describe('and commits it, then succeeds', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async ctx => {
          await postgresTransaction(ctx).query('commit')
        })
      })

      it('should handle it once, and send its event', () => {
        expect(harness.attempts.get(value)).toEqual(1)
        expect(harness.published).toContain(value)
      })

      it('should keep what it wrote', async () => {
        expect(await countWrites(value)).toEqual(1)
      })

      it('should log one error that names the message', () => {
        harness.verifyLogged(value, Times.once())
      })

      it("should not log the handler's SQL", () => {
        harness.logger.verify(
          l =>
            l.error(
              It.isAny(),
              It.is(context => JSON.stringify(context).includes('insert into'))
            ),
          Times.never()
        )
      })
    })

    describe.each<{ how: string; end: Work }>([
      {
        how: 'commits it',
        end: async ctx => {
          await postgresTransaction(ctx).query('commit')
        }
      },
      {
        how: 'commits it after another statement of the same query',
        end: async ctx => {
          await postgresTransaction(ctx).query('select 1; commit')
        }
      },
      {
        how: 'commits it and begins another, which it leaves open',
        end: async ctx => {
          await postgresTransaction(ctx).query('commit; begin')
        }
      },
      {
        how: 'runs a transaction of its own, as an ORM does',
        end: async ctx => {
          await postgresTransaction(ctx).query('begin')
          await postgresTransaction(ctx).query('select 1')
          await postgresTransaction(ctx).query('commit')
        }
      }
    ])('and $how, then fails', ({ end }) => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            await end(ctx, attempt)
          }
          failFirst(attempt)
        })
      })

      itShouldRetryIt(() => ({ harness, value }))

      it('should keep what each attempt wrote', async () => {
        expect(await countWrites(value)).toEqual(2)
      })

      it('should log one error that names the message', () => {
        harness.verifyLogged(value, Times.once())
      })
    })

    describe('and commits it and begins another that Postgres rolls back', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            await postgresTransaction(ctx).query('commit; begin')
            await postgresTransaction(ctx)
              .query('select 1 / 0')
              .catch(() => undefined)
          }
        })
      })

      itShouldRetryIt(() => ({ harness, value }))
    })

    describe('and commits it, and a copy of the message arrives before it fails', () => {
      const value = randomUUID()

      beforeAll(async () => {
        const committed = once(harness.events, `committed-${value}`)
        const copyHandled = once(harness.events, `handled-${value}`)
        harness.setWork(value, async (ctx, attempt) => {
          if (attempt === 1) {
            await postgresTransaction(ctx).query('commit')
            harness.events.emit(`committed-${value}`)
            await copyHandled
          }
          failFirst(attempt)
        })
        await harness.bus.send(new RunTask(value), { messageId: value })
        await committed
        await harness.bus.send(new RunTask(value), { messageId: value })
        await harness.queue.idle()
      })

      itShouldRetryIt(() => ({ harness, value }))
    })

    describe('and rolls it back, and a copy of the message is handled before it fails', () => {
      const value = randomUUID()

      beforeAll(async () => {
        const rolledBack = once(harness.events, `rolled-back-${value}`)
        const copyHandled = once(harness.events, `handled-${value}`)
        harness.setWork(value, async (ctx, attempt) => {
          if (attempt === 1) {
            await postgresTransaction(ctx).query('rollback')
            harness.events.emit(`rolled-back-${value}`)
            await copyHandled
          }
          failFirst(attempt)
        })
        await harness.bus.send(new RunTask(value), { messageId: value })
        await rolledBack
        await harness.bus.send(new RunTask(value), { messageId: value })
        await harness.queue.idle()
      })

      it("should keep the copy's inbox record, so the retry is skipped", () => {
        expect(harness.attempts.get(value)).toEqual(2)
        expect(harness.published.filter(v => v === value)).toHaveLength(1)
      })

      it('should log one error that names the message', () => {
        harness.verifyLogged(value, Times.once())
      })
    })

    describe('and commits it, then fails, next to a workflow', () => {
      const value = randomUUID()

      beforeAll(async () => {
        harness.setWork(`command-${value}`, async (ctx, attempt) => {
          if (attempt === 1) {
            await postgresTransaction(ctx).query('commit')
          }
          failFirst(attempt)
        })
        await harness.bus.send(new TestCommand(value), { messageId: value })
        await harness.queue.idle()
      })

      it('should retry the message', () => {
        expect(harness.attempts.get(`command-${value}`)).toEqual(2)
      })

      it('should send what the workflow sends', () => {
        expect(harness.published).toContain(value)
      })

      it('should start the workflow again, as the first start was kept', async () => {
        const { rowCount } = await pool.query(
          `select 1 from "${schemaName}"."${TestWorkflowState.NAME.toLowerCase()}" where data->>'property1' = $1`,
          [value]
        )
        expect(rowCount).toEqual(2)
      })
    })

    describe('and the work of bus.transaction() commits it, then fails', () => {
      const value = randomUUID()
      const workError = new Error('Work failed')
      let error: unknown

      beforeAll(async () => {
        harness.logger.reset()
        error = await harness.bus
          .transaction(async ctx => {
            await postgresTransaction(ctx).query(
              `insert into ${writesTable} (value) values ($1)`,
              [value]
            )
            await ctx.publish(new TaskRan(value))
            await postgresTransaction(ctx).query('commit')
            throw workError
          })
          .catch((e: unknown) => e)
        await harness.queue.idle()
      })

      it('should reject with what the work threw', () => {
        expect(error).toBe(workError)
      })

      it('should keep what it wrote, but not send its event', async () => {
        expect(await countWrites(value)).toEqual(1)
        expect(harness.published).not.toContain(value)
      })

      it('should log one error, without a message', () => {
        harness.logger.verify(
          l =>
            l.error(
              It.is<string>(message => ENDED_EARLY.test(message)),
              It.is<Record<string, unknown>>(
                ({ messageName, messageId }) =>
                  messageName === undefined && messageId === undefined
              )
            ),
          Times.once()
        )
      })
    })
  })

  describe.each<{
    driver: string
    getTransactionStatus: PoolClient['getTransactionStatus'] | undefined
  }>([
    { driver: 'an older pg', getTransactionStatus: undefined },
    {
      driver: 'an older pg-native',
      getTransactionStatus: () => {
        throw new TypeError('getTransactionStatus is not a function')
      }
    }
  ])(
    "when $driver can't tell whether a transaction is open",
    ({ getTransactionStatus }) => {
      const harness = createHarness(poolWithoutStatus(getTransactionStatus))

      beforeAll(harness.start)
      afterAll(async () => harness.bus.dispose())

      describe('and a handler commits it, then fails', () => {
        let value: string

        beforeAll(async () => {
          value = await harness.run(async (ctx, attempt) => {
            if (attempt === 1) {
              await postgresTransaction(ctx).query('commit')
            }
            failFirst(attempt)
          })
        })

        itShouldRetryIt(() => ({ harness, value }))

        it('should log one error that names the message', () => {
          harness.verifyLogged(value, Times.once())
        })
      })

      describe('and a handler commits it, then succeeds', () => {
        let value: string

        beforeAll(async () => {
          value = await harness.run(async ctx => {
            await postgresTransaction(ctx).query('commit')
          })
        })

        it('should send its event', () => {
          expect(harness.published).toContain(value)
        })

        it('should log nothing', () => {
          harness.verifyLogged(value, Times.never())
        })
      })
    }
  )
})
