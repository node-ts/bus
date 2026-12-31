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
import { UnreliableServer } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Pool, PoolClient, QueryConfig } from 'pg'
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

jest.setTimeout(30_000)

const schemaName = 'outbox_ended_early'
const connection = {
  connectionString:
    process.env.POSTGRES_URL ||
    'postgres://postgres:password@localhost:6432/postgres'
}
const writesTable = `"${schemaName}"."writes"`
const LOSE_CONNECTION = 'select pg_terminate_backend(pg_backend_pid())'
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

  const createSut = (persistencePool?: Pool): PostgresPersistence => {
    const sut = new PostgresPersistence(
      { connection, schemaName },
      persistencePool
    )
    sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
    return sut
  }

  /**
   * Begins handling a message, and ends it
   * @returns whether it hadn't been handled yet
   */
  const recordOnce = async (
    sut: PostgresPersistence,
    messageId: string,
    end: 'commit' | 'rollback' = 'commit'
  ): Promise<boolean> => {
    const transaction = await sut.beginTransaction()
    const isRecorded = await transaction.recordIncomingMessage!(
      'endpoint',
      messageId
    )
    await transaction[end]()
    return isRecorded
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
      },
      {
        how: 'commits it, then loses its connection',
        end: async ctx => {
          await postgresTransaction(ctx).query('commit')
          await postgresTransaction(ctx).query(LOSE_CONNECTION)
        }
      },
      {
        how: 'commits it and begins another, then loses its connection',
        end: async ctx => {
          await postgresTransaction(ctx).query('commit')
          await postgresTransaction(ctx).query('begin')
          await postgresTransaction(ctx).query(LOSE_CONNECTION)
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

  describe('when a handler commits the transaction, and the bus loses the connection as it commits', () => {
    let losesConnection = false
    const lossyPool = new Pool(connection)
    // One of a transaction can be lost, and the persistence listens for that
    lossyPool.on('error', () => undefined)
    lossyPool.on('connect', client => {
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => Promise<unknown>
      Object.assign(client, {
        query: async (...args: unknown[]) => {
          if (args[0] === 'commit' && losesConnection) {
            losesConnection = false
            return query(LOSE_CONNECTION)
          }
          return query(...args)
        }
      })
    })
    const harness = createHarness(lossyPool)
    let value: string

    beforeAll(async () => {
      await harness.start()
      value = await harness.run(async (ctx, attempt) => {
        if (attempt === 1) {
          await postgresTransaction(ctx).query('commit; select 1')
          losesConnection = true
        }
      })
    })

    afterAll(async () => harness.bus.dispose())

    itShouldRetryIt(() => ({ harness, value }))

    it('should not keep the messages of the first attempt', async () => {
      const { rows } = await pool.query(
        `select 1 from "${schemaName}".outgoing_messages where message->>'value' = $1`,
        [value]
      )
      expect(rows).toEqual([])
    })
  })

  describe('when a handler commits the transaction, and the server then restarts', () => {
    const { hostname, port } = new URL(connection.connectionString)
    const server = new UnreliableServer({
      host: hostname,
      port: Number(port || 5432)
    })
    const messageId = randomUUID()
    let sut: PostgresPersistence
    let rollbackError: unknown
    let isRecordedByOther: boolean

    beforeAll(async () => {
      const address = await server.listen()
      const url = new URL(connection.connectionString)
      url.hostname = address.host
      url.port = String(address.port)
      sut = createSut(new Pool({ connectionString: url.toString() }))
      await sut.provision({ workflows: [], dryRun: false })
      const transaction = await sut.beginTransaction()
      await transaction.recordIncomingMessage!('endpoint', messageId)
      await postgresTransaction({ transaction }).query('commit')
      server.mode = 'down'
      server.drop()
      setTimeout(() => {
        server.mode = 'up'
      }, 2_000)
      rollbackError = await transaction.rollback().catch((e: unknown) => e)
      // The bus only gives the message back after this, so another process gets it now at the earliest
      const other = createSut()
      isRecordedByOther = await recordOnce(other, messageId)
      await other.dispose()
    })

    afterAll(async () => {
      await sut.dispose()
      await server.close()
    })

    it('should reject the rollback with the error of the connection', () => {
      expect(rollbackError).toBeInstanceOf(Error)
    })

    it('should not keep that the message was handled', () => {
      expect(isRecordedByOther).toEqual(true)
    })
  })

  describe("when a handler commits the transaction, its connection is lost, and the inbox record can't be removed", () => {
    const retried = randomUUID()
    const handledElsewhere = randomUUID()
    let sut: PostgresPersistence
    let recorded: Record<'failedRetry' | 'retry' | 'copy' | 'other', boolean>
    let isRecordedAfterOther: boolean

    beforeAll(async () => {
      const failingPool = new Pool(connection)
      failingPool.on('error', () => undefined)
      failingPool.on('connect', client => {
        const query = client.query.bind(client) as (
          ...args: unknown[]
        ) => Promise<unknown>
        Object.assign(client, {
          query: async (...args: unknown[]) => {
            // Only what removes a record outside of a transaction sets this
            if (
              /delete from.*lock_timeout/s.test(
                (args[0] as QueryConfig).text ?? ''
              )
            ) {
              throw new Error('Not removed')
            }
            return query(...args)
          }
        })
      })
      sut = createSut(failingPool)
      const other = createSut()
      await sut.provision({ workflows: [], dryRun: false })
      // They only settle once the pool ends
      const rollbacks: Promise<void>[] = []
      const leave = (messageId: string) =>
        new Promise<void>(resolve => {
          rollbacks.push(
            (async () => {
              const transaction = await sut.beginTransaction()
              await transaction.recordIncomingMessage!('endpoint', messageId)
              await postgresTransaction({ transaction }).query('commit')
              await postgresTransaction({ transaction })
                .query(LOSE_CONNECTION)
                .catch(() => undefined)
              const rollback = transaction.rollback()
              resolve()
              await rollback
            })()
          )
        })
      await leave(retried)
      recorded = {
        failedRetry: await recordOnce(sut, retried, 'rollback'),
        retry: await recordOnce(sut, retried),
        copy: await recordOnce(sut, retried),
        other: await recordOnce(other, retried)
      }
      await leave(handledElsewhere)
      // As if the record had been removed after all
      await pool.query(
        `delete from "${schemaName}".inbox where message_id = $1`,
        [handledElsewhere]
      )
      await recordOnce(other, handledElsewhere)
      isRecordedAfterOther = await recordOnce(sut, handledElsewhere)
      const settled = Promise.allSettled(rollbacks)
      await sut.dispose()
      await settled
      await other.dispose()
    })

    it('should let each retry in the same process handle the message, until one succeeds', () => {
      expect(recorded).toEqual({
        failedRetry: true,
        retry: true,
        copy: false,
        other: false
      })
    })

    it('should not let a retry handle it once another process has', () => {
      expect(isRecordedAfterOther).toEqual(false)
    })
  })

  describe('when a transaction stores messages after a handler committed it', () => {
    const messageId = randomUUID()
    const outgoingId = randomUUID()
    let sut: PostgresPersistence
    let isRecordedAgain: boolean
    let stored: unknown[]

    beforeAll(async () => {
      sut = new PostgresPersistence({ connection, schemaName })
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      await sut.provision({ workflows: [], dryRun: false })
      const transaction = await sut.beginTransaction()
      await transaction.recordIncomingMessage!('endpoint', messageId)
      await postgresTransaction({ transaction }).query('commit')
      await transaction.storeOutgoingMessages([
        {
          id: outgoingId,
          kind: 'send',
          message: new RunTask('value'),
          attributes: { attributes: {}, stickyAttributes: {} },
          headers: {},
          dueAt: new Date()
        }
      ])
      await transaction.rollback()
      ;({ rows: stored } = await pool.query(
        `select 1 from "${schemaName}".outgoing_messages where id = $1`,
        [outgoingId]
      ))
      const retry = await sut.beginTransaction()
      isRecordedAgain = await retry.recordIncomingMessage!(
        'endpoint',
        messageId
      )
      await retry.rollback()
    })

    afterAll(async () => sut.dispose())

    it('should not keep the messages once it is rolled back', () => {
      expect(stored).toEqual([])
    })

    it('should not keep that the message was handled', () => {
      expect(isRecordedAgain).toEqual(true)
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
