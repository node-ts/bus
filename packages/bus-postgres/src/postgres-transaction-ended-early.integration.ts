import {
  Bus,
  BusInstance,
  causedBy,
  deadLetter,
  HandlerContext,
  handlerFor,
  InMemoryQueue,
  Logger,
  retry
} from '@node-ts/bus-core'
import { UnreliableServer } from '@node-ts/bus-test'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  Connection,
  Pool,
  PoolClient,
  Query,
  QueryConfig,
  QueryResult
} from 'pg'
import QueryStream from 'pg-query-stream'
import { IMock, It, Mock, Times } from 'typemoq'
import { messageTypes, RunTask, TaskRan } from '../test'
import { TransactionEndedEarly, TransactionStatementRefused } from './error'
import { PostgresPersistence } from './postgres-persistence'
import {
  postgresTransaction,
  PostgresTransactionClient
} from './postgres-transaction'

jest.setTimeout(30_000)

const schemaName = 'outbox_ended_early'
const connection = {
  connectionString:
    process.env.POSTGRES_URL ||
    'postgres://postgres:password@localhost:6432/postgres'
}
const writesTable = `"${schemaName}"."writes"`
const KEPT =
  /ended the bus' transaction, so what was written until then was kept/

/**
 * A string for the server, but not on a connection without `standard_conforming_strings`, so the bus runs what's after it
 */
const UNCLEAR = "select '\\'; "

type Context = Pick<HandlerContext, 'transaction'>

/**
 * `pg` also takes a timeout with a query, which its types don't have
 */
type Statement = QueryConfig & { query_timeout?: number }

/**
 * What a handler does with the transaction, given how many times it has been called for the message
 */
type Work = (ctx: Context, attempt: number) => Promise<unknown>

/**
 * A pool whose clients can't tell whether a transaction is open, as with an older `pg`, or `pg-native`
 */
const poolWithoutStatus = (
  getTransactionStatus: PoolClient['getTransactionStatus'] | undefined
): Pool => {
  const pool = new Pool(connection)
  pool.on('connect', client => Object.assign(client, { getTransactionStatus }))
  return pool
}

/**
 * Runs a statement as libraries do that don't use promises
 */
const queryWithCallback = async (
  client: PostgresTransactionClient,
  statement: Statement
): Promise<QueryResult> =>
  new Promise((resolve, reject) => {
    client.query(statement, (error: Error | undefined, result) =>
      error ? reject(error) : resolve(result)
    )
  })

/**
 * Commits with an object that has other text than it sends, and waits until it has
 */
const commitWithObject = async (
  client: PostgresTransactionClient
): Promise<unknown> => {
  const query = new Query('select 1')
  client.query(
    Object.assign(query, {
      submit: (sender: Connection) =>
        (sender as unknown as { query(sql: string): void }).query('commit')
    })
  )
  return once(query, 'end')
}

describe('PostgresPersistence', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = new Pool(connection)
    await pool.query(`drop schema if exists "${schemaName}" cascade`)
    await pool.query(`create schema "${schemaName}"`)
    await pool.query(`create table ${writesTable} (value text not null)`)
    await pool.query(
      `create procedure "${schemaName}".write_and_commit() language plpgsql as $$ begin commit; end $$`
    )
  })

  afterAll(async () => {
    await pool.query(`drop schema if exists "${schemaName}" cascade`)
    await pool.end()
  })

  const write = async (ctx: Context, value: string) =>
    postgresTransaction(ctx).query(
      `insert into ${writesTable} (value) values ($1)`,
      [value]
    )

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
   * Whether the server is still running `pg_sleep` on a connection
   */
  const isSleeping = async (pid: number): Promise<boolean> => {
    const { rowCount } = await pool.query(
      `select 1 from pg_stat_activity where pid = $1 and wait_event = 'PgSleep'`,
      [pid]
    )
    return rowCount === 1
  }

  /**
   * Counts the messages that handlers sent for a message and that wait to be sent
   */
  const countStored = async (value: string): Promise<number> => {
    const { rowCount } = await pool.query(
      `select 1 from "${schemaName}".outgoing_messages where message->>'value' = $1`,
      [value]
    )
    return rowCount!
  }

  /**
   * Runs a bus whose handler writes a row, publishes an event, then does some work of the test's
   */
  const createHarness = (persistencePool?: Pool) => {
    const works = new Map<string, Work>()
    const attempts = new Map<string, number>()
    const errors = new Map<string, unknown[]>()
    const published: string[] = []
    const events = new EventEmitter()
    const queue = new InMemoryQueue({ receiveTimeoutMs: 100 })
    const logger: IMock<Logger> = Mock.ofType<Logger>()

    const bus: BusInstance = Bus.configure()
      .withMessageTypes(messageTypes)
      .withLogger(() => logger.object)
      .withTransport(queue)
      .withPersistence(
        new PostgresPersistence({ connection, schemaName }, persistencePool)
      )
      .withOutbox()
      .withConcurrency(2)
      .withRecoverability(({ failedAttempts, error, message }) => {
        const { value } = message as RunTask
        errors.set(value, [...(errors.get(value) ?? []), error])
        return failedAttempts < 3 ? retry(0) : deadLetter()
      })
      .withHandler(
        handlerFor(RunTask, async ({ value }, _attributes, ctx) => {
          const attempt = (attempts.get(value) ?? 0) + 1
          attempts.set(value, attempt)
          await write(ctx, value)
          await ctx.publish(new TaskRan(value))
          await works.get(value)?.(ctx, attempt)
        }),
        handlerFor(TaskRan, ({ value }) => {
          published.push(value)
        })
      )
      .withMiddleware({
        incoming: async ({ attributes }, next) => {
          await next()
          events.emit(`handled-${attributes.messageId}`)
        }
      })
      .withAutoProvision()
      .build()

    const send = async (work: Work, value: string = randomUUID()) => {
      works.set(value, work)
      await bus.send(new RunTask(value), { messageId: value })
      return value
    }

    return {
      bus,
      queue,
      events,
      attempts,
      /**
       * Whether each attempt that failed did so with an error
       */
      failedWith: (value: string, type: new (value: string) => Error) =>
        errors.get(value)?.map(error => causedBy(error, [type])),
      send,
      timesPublished: (value: string) =>
        published.filter(v => v === value).length,
      start: async () => {
        await bus.initialize()
        await bus.start()
      },
      /**
       * Sends a command whose handler does `work`, and waits until it's settled for good
       */
      run: async (work: Work): Promise<string> => {
        const value = await send(work)
        await queue.idle()
        return value
      },
      verifyLogged: (value: string, times: Times) =>
        logger.verify(
          l =>
            l.error(
              It.is<string>(message => KEPT.test(message)),
              It.is<Record<string, unknown>>(
                context =>
                  context.messageId === value &&
                  context.messageName === RunTask.NAME &&
                  !JSON.stringify(context).includes('select')
              )
            ),
          times
        )
    }
  }

  describe('when a handler has not awaited a query yet', () => {
    /**
     * Runs a handler in a process of its own, which an unhandled rejection ends
     */
    const run = async (first: string, second: string) =>
      promisify(execFile)(process.execPath, [
        join(__dirname, '..', 'test', 'unawaited-query.mts'),
        connection.connectionString,
        schemaName,
        first,
        second
      ]).then(
        ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
        (error: { code: number; stdout: string; stderr: string }) => ({
          exitCode: error.code,
          stdout: error.stdout,
          stderr: error.stderr
        })
      )

    describe.each([
      {
        how: 'and a commit after it is refused',
        first: 'select 1',
        second: 'commit'
      },
      { how: 'and it is refused', first: 'commit', second: 'select 1' },
      {
        how: 'and it is a commit that is not refused',
        first: `${UNCLEAR}commit`,
        second: 'select 1'
      }
    ])('$how', ({ first, second }) => {
      let result: Awaited<ReturnType<typeof run>>

      beforeAll(async () => {
        result = await run(first, second)
      })

      it('should fail the message, but not end the process', () => {
        expect(result).toMatchObject({ exitCode: 0 })
        expect(result.stdout).toContain('Handled after 2 attempts')
      })
    })

    describe('and it fails by itself', () => {
      let result: Awaited<ReturnType<typeof run>>

      beforeAll(async () => {
        result = await run('select 1 / 0', 'select 1')
      })

      it('should be reported as unhandled', () => {
        expect(result.exitCode).toEqual(1)
        expect(result.stderr).toContain('division by zero')
      })
    })
  })

  describe('when handlers use its transaction', () => {
    const harness = createHarness()

    beforeAll(harness.start)
    afterAll(async () => harness.bus.dispose())

    const itShouldBeHandledOnce = (get: () => string): void => {
      it('should keep what one attempt wrote, and send its event once', async () => {
        expect(await countWrites(get())).toEqual(1)
        expect(harness.timesPublished(get())).toEqual(1)
      })
    }

    describe.each<[string, (client: PostgresTransactionClient) => unknown]>([
      ['commit', async client => client.query('commit')],
      [
        'commit after a comment',
        async client => client.query('/* traced */ COMMIT and chain')
      ],
      [
        'commit after another statement',
        async client => client.query('select 1; commit')
      ],
      ['begin', async client => client.query('-- traced\n begin')],
      ['rollback', async client => client.query('rollback')],
      ['end', async client => client.query({ text: 'end' })],
      [
        'start transaction',
        async client =>
          client.query({ name: 'start', text: 'start transaction' })
      ],
      [
        'prepare transaction',
        async client => client.query("prepare transaction 'a'")
      ],
      [
        'abort with a callback',
        async client => queryWithCallback(client, { text: 'abort' })
      ],
      [
        'commit in an object that sends itself',
        client => client.query(new Query('commit'))
      ],
      [
        'commit in a cursor',
        client => client.query(new QueryStream('commit').cursor)
      ],
      ['commit in a stream', client => client.query(new QueryStream('commit'))]
    ])('and a handler runs %s', (_, endTransaction) => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            await endTransaction(postgresTransaction(ctx))
          }
        })
      })

      it('should refuse it, and fail the message', () => {
        expect(harness.failedWith(value, TransactionStatementRefused)).toEqual([
          true
        ])
      })

      itShouldBeHandledOnce(() => value)
    })

    describe.each(['commit', 'rollback'])(
      'and a handler catches the error of a %s that is refused',
      statement => {
        const later = randomUUID()
        let value: string
        let laterError: unknown
        let error: unknown

        const endTransaction = async (ctx: Context) =>
          postgresTransaction(ctx)
            .query(statement)
            .catch(() => undefined)

        beforeAll(async () => {
          value = await harness.run(async (ctx, attempt) => {
            if (attempt === 1) {
              await endTransaction(ctx)
              laterError = await write(ctx, later).catch((e: unknown) => e)
            }
          })
          error = await harness.bus
            .transaction(endTransaction)
            .catch((e: unknown) => e)
        })

        it('should run nothing after it, and fail the message', async () => {
          expect(await countWrites(later)).toEqual(0)
          expect(laterError).toBeInstanceOf(TransactionStatementRefused)
          expect(
            harness.failedWith(value, TransactionStatementRefused)
          ).toEqual([true])
        })

        itShouldBeHandledOnce(() => value)

        it('should fail a bus.transaction() too', () => {
          expect(error).toBeInstanceOf(TransactionStatementRefused)
        })
      }
    )

    describe('and a handler runs statements that only contain such a word', () => {
      const undone = randomUUID()
      let value: string

      beforeAll(async () => {
        value = await harness.run(async ctx => {
          const client = postgresTransaction(ctx)
          await client.query('savepoint before_all')
          await write(ctx, undone)
          await client.query('rollback to savepoint before_all')
          await client.query('release savepoint before_all')
          await client.query("select 'it''s; commit' as commit; -- ; commit")
          await client.query('do $$ begin perform 1; end $$')
          await client.query(
            'create or replace function pg_temp.one() returns int begin atomic select 1; end'
          )
          await client.query('prepare transaction as select 1')
          await client.query('deallocate transaction')
        })
      })

      it('should run them, and go on with the transaction', async () => {
        expect(harness.attempts.get(value)).toEqual(1)
        expect(await countWrites(undone)).toEqual(0)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and a handler calls a procedure that commits, and catches the error', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            await postgresTransaction(ctx)
              .query(`call "${schemaName}".write_and_commit()`)
              .catch(() => undefined)
          }
        })
      })

      it('should fail the message, since Postgres refuses the commit', () => {
        expect(harness.attempts.get(value)).toEqual(2)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe.each<[string, number, Work]>([
      [
        'commits it after a string that ends in a backslash',
        2,
        async ctx => postgresTransaction(ctx).query(`${UNCLEAR}commit`)
      ],
      [
        'commits it after a function with a body of statements',
        2,
        async ctx =>
          postgresTransaction(ctx).query(
            'create or replace function pg_temp.one() returns int begin atomic select 1; end; commit'
          )
      ],
      [
        'commits it with a callback',
        2,
        async ctx =>
          queryWithCallback(postgresTransaction(ctx), {
            text: `${UNCLEAR}commit`
          })
      ],
      [
        'commits it with an object that has other text than it sends',
        2,
        async ctx => commitWithObject(postgresTransaction(ctx))
      ],
      [
        'rolls it back',
        1,
        async ctx => postgresTransaction(ctx).query(`${UNCLEAR}rollback`)
      ]
    ])('and a handler %s', (_, writes, endTransaction) => {
      const later = randomUUID()
      let value: string
      let laterError: unknown

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            await endTransaction(ctx, attempt).catch(() => undefined)
            laterError = await write(ctx, later).catch((e: unknown) => e)
          }
        })
      })

      it('should run nothing after it, and fail the message', async () => {
        expect(await countWrites(later)).toEqual(0)
        expect(laterError).toBeInstanceOf(TransactionEndedEarly)
        expect(laterError).toMatchObject({ messageName: RunTask.NAME })
        expect(harness.failedWith(value, TransactionEndedEarly)).toEqual([true])
      })

      it('should handle the retry, rather than skip it as handled', () => {
        expect(harness.attempts.get(value)).toEqual(2)
        expect(harness.timesPublished(value)).toEqual(1)
      })

      it('should keep what was committed, and log that once', async () => {
        expect(await countWrites(value)).toEqual(writes)
        harness.verifyLogged(value, Times.exactly(writes - 1))
      })
    })

    describe.each([
      {
        how: 'a promise',
        run: async (client: PostgresTransactionClient, sql: Statement) =>
          client.query(sql)
      },
      { how: 'a callback', run: queryWithCallback }
    ])(
      'and a handler commits it in a query that then fails, and catches the error of $how',
      ({ run }) => {
        const later = randomUUID()
        let value: string
        let error: unknown

        const commitAndFail = async (ctx: Context) =>
          // Undoing the table takes a moment, in which the client has the error, but not yet the transaction's status
          run(postgresTransaction(ctx), {
            text: `${UNCLEAR}commit; create table "${schemaName}".undone as select generate_series(1, 200000); select 1 / 0`
          }).catch(() => undefined)

        beforeAll(async () => {
          value = await harness.run(async (ctx, attempt) => {
            if (attempt === 1) {
              await commitAndFail(ctx)
              await write(ctx, later).catch(() => undefined)
            }
          })
          error = await harness.bus
            .transaction(commitAndFail)
            .catch((e: unknown) => e)
        })

        it('should run nothing after it', async () => {
          expect(await countWrites(later)).toEqual(0)
        })

        it('should fail the message, and send its event once', async () => {
          expect(harness.failedWith(value, TransactionEndedEarly)).toEqual([
            true
          ])
          expect(harness.timesPublished(value)).toEqual(1)
          // One that the failed attempt stored would be sent later
          expect(await countStored(value)).toEqual(0)
        })

        it('should fail a bus.transaction() too', () => {
          expect(error).toBeInstanceOf(TransactionEndedEarly)
        })
      }
    )

    describe.each([
      {
        how: 'a callback',
        sql: `${UNCLEAR}commit; select pg_sleep(1)`,
        run: queryWithCallback,
        failures: [true]
      },
      {
        how: 'a promise',
        sql: `${UNCLEAR}commit; select pg_sleep(1)`,
        run: async (client: PostgresTransactionClient, sql: Statement) =>
          client.query(sql),
        failures: [true]
      },
      {
        how: 'a promise, without a commit',
        sql: `${UNCLEAR}select pg_sleep(1)`,
        run: async (client: PostgresTransactionClient, sql: Statement) =>
          client.query(sql),
        failures: undefined
      }
    ])(
      'and a query that may commit it exceeds its query_timeout, with $how',
      ({ sql, run, failures }) => {
        const later = randomUUID()
        let value: string
        let wasRunning = false
        let writesWhileOpen: number

        beforeAll(async () => {
          value = await harness.run(async (ctx, attempt) => {
            if (attempt === 1) {
              const client = postgresTransaction(ctx)
              const { rows } = await client.query<{ pid: number }>(
                'select pg_backend_pid() as pid'
              )
              await run(client, { text: sql, query_timeout: 300 }).catch(
                () => undefined
              )
              wasRunning = await isSleeping(rows[0].pid)
              await write(ctx, later).catch(() => undefined)
              writesWhileOpen = await countWrites(later)
            }
          })
        })

        it('should give the handler the error while the server runs the query', () => {
          expect(wasRunning).toEqual(true)
        })

        it('should not commit what the handler runs next by itself', async () => {
          expect(writesWhileOpen).toEqual(0)
          expect(await countWrites(later)).toEqual(failures ? 0 : 1)
        })

        it('should only fail the message if the transaction has ended', () => {
          expect(harness.failedWith(value, TransactionEndedEarly)).toEqual(
            failures
          )
          expect(harness.timesPublished(value)).toEqual(1)
        })
      }
    )

    describe.each<
      [string, (client: PostgresTransactionClient) => Promise<unknown>]
    >([
      [
        'leaves another open',
        async client => client.query(`${UNCLEAR}commit; begin`)
      ],
      [
        'begins another beside it',
        async client =>
          Promise.allSettled([
            client.query(`${UNCLEAR}commit`),
            client.query(`${UNCLEAR}begin`)
          ])
      ]
    ])('and a handler commits it and %s, then fails', (_, commitAndBegin) => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            await commitAndBegin(postgresTransaction(ctx))
            throw new Error('Handler failed')
          }
        })
      })

      it('should handle the retry, and log that the first attempt was kept', () => {
        expect(harness.attempts.get(value)).toEqual(2)
        expect(harness.timesPublished(value)).toEqual(1)
        harness.verifyLogged(value, Times.once())
      })
    })

    describe.each(['commit', 'rollback'])(
      'and a handler runs a %s that is not refused, and a copy of the message is handled before it fails',
      statement => {
        const value = randomUUID()

        beforeAll(async () => {
          const ended = once(harness.events, `ended-${value}`)
          const copyHandled = once(harness.events, `handled-${value}`)
          await harness.send(async (ctx, attempt) => {
            if (attempt === 1) {
              await postgresTransaction(ctx)
                .query(UNCLEAR + statement)
                .catch(() => undefined)
              harness.events.emit(`ended-${value}`)
              await copyHandled
            }
          }, value)
          await ended
          await harness.bus.send(new RunTask(value), { messageId: value })
          await harness.queue.idle()
        })

        it('should handle the copy, and then skip the retry', () => {
          expect(harness.attempts.get(value)).toEqual(2)
          expect(harness.timesPublished(value)).toEqual(1)
        })
      }
    )

    describe.each([
      {
        how: 'runs a commit',
        sql: 'commit',
        error: TransactionStatementRefused,
        writes: 0
      },
      {
        how: 'commits in a way that is not refused',
        sql: `${UNCLEAR}commit`,
        error: TransactionEndedEarly,
        writes: 1
      }
    ])(
      'and the work of bus.transaction() $how',
      ({ sql, error: expected, writes }) => {
        const value = randomUUID()
        let error: unknown

        beforeAll(async () => {
          error = await harness.bus
            .transaction(async ctx => {
              await write(ctx, value)
              await ctx.publish(new TaskRan(value))
              await postgresTransaction(ctx).query(sql)
            })
            .catch((e: unknown) => e)
          await harness.queue.idle()
        })

        it('should reject, with where to read more', () => {
          expect(error).toBeInstanceOf(expected)
          expect((error as TransactionEndedEarly).help).toContain(
            'outbox-orms#a-transaction-of-its-own'
          )
        })

        it('should not send its event', async () => {
          expect(await countWrites(value)).toEqual(writes)
          expect(harness.timesPublished(value)).toEqual(0)
        })
      }
    )

    describe('and the work of bus.transaction() catches that it committed', () => {
      const value = randomUUID()
      let error: unknown

      beforeAll(async () => {
        error = await harness.bus
          .transaction(async ctx => {
            await ctx.publish(new TaskRan(value))
            await postgresTransaction(ctx)
              .query(`${UNCLEAR}commit`)
              .catch(() => undefined)
          })
          .catch((e: unknown) => e)
        await harness.queue.idle()
      })

      it('should not store or send its messages', async () => {
        expect(error).toBeInstanceOf(TransactionEndedEarly)
        expect(harness.timesPublished(value)).toEqual(0)
        expect(await countStored(value)).toEqual(0)
      })
    })
  })

  describe('when a handler commits the transaction in a way that is not refused', () => {
    const LOST =
      /the retry is skipped as already handled, and the message is lost/
    const { hostname, port } = new URL(connection.connectionString)

    const createSut = (persistencePool?: Pool) => {
      const logger = Mock.ofType<Logger>()
      const sut = new PostgresPersistence(
        { connection, schemaName },
        persistencePool
      )
      sut.prepare({ loggerFactory: () => logger.object })
      return { sut, logger }
    }
    const begin = async (sut: PostgresPersistence, messageId: string) => {
      const transaction = await sut.beginTransaction()
      const isRecorded = await transaction.recordIncomingMessage!(
        'endpoint',
        messageId
      )
      return {
        transaction,
        isRecorded,
        client: postgresTransaction({ transaction })
      }
    }
    let other: PostgresPersistence

    /**
     * Whether another process handles a message, rather than skip it as handled
     */
    const isHandledElsewhere = async (messageId: string): Promise<boolean> => {
      const { transaction, isRecorded } = await begin(other, messageId)
      await transaction.commit()
      return isRecorded
    }

    /**
     * Waits, for up to 5 seconds, until another connection finds a row, or doesn't any more
     */
    const waitFor = async (
      sql: string,
      value: unknown,
      isThere = true
    ): Promise<void> => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rowCount } = await pool.query(sql, [value])
        if ((rowCount === 1) === isThere) {
          return
        }
        await pool.query('select pg_sleep(0.05)')
      }
    }
    const inboxRecord = `select 1 from "${schemaName}".inbox where message_id = $1`

    beforeAll(async () => {
      other = createSut().sut
      await other.provision({ workflows: [], dryRun: false })
    })

    afterAll(async () => other.dispose())

    /**
     * Does some work in a transaction, and then loses the connection before the bus ends it
     * @param isServerDown whether the server can't be connected to again either
     * @param end how the bus ends it
     */
    const workThenLoseConnection = async (
      messageId: string,
      work: (client: PostgresTransactionClient) => Promise<unknown>,
      isServerDown = true,
      end: 'commit' | 'rollback' = 'rollback'
    ) => {
      const server = new UnreliableServer({
        host: hostname,
        port: Number(port || 5432)
      })
      const address = await server.listen()
      const url = new URL(connection.connectionString)
      url.hostname = address.host
      url.port = String(address.port)
      const { sut, logger } = createSut(
        new Pool({ connectionString: url.toString() })
      )
      const { transaction, client } = await begin(sut, messageId)
      await work(client).catch(() => undefined)
      if (isServerDown) {
        server.mode = 'down'
      }
      server.drop()
      const error = await transaction[end]().catch((e: unknown) => e)
      await sut.dispose()
      await server.close()
      return { error, logger }
    }

    describe.each<[string, (client: PostgresTransactionClient) => unknown]>([
      ['a promise', async client => client.query(`${UNCLEAR}commit`)],
      [
        'a callback',
        async client => queryWithCallback(client, { text: `${UNCLEAR}commit` })
      ],
      ['an object that sends itself', commitWithObject]
    ])('with %s, and the server then restarts', (_, commit) => {
      const messageId = randomUUID()
      let error: unknown

      beforeAll(async () => {
        ;({ error } = await workThenLoseConnection(messageId, async client => {
          await Promise.allSettled([commit(client)])
          await waitFor(inboxRecord, messageId, false)
        }))
      })

      it('should reject the rollback, but let another process handle the retry', async () => {
        expect(error).toBeInstanceOf(Error)
        expect(await isHandledElsewhere(messageId)).toEqual(true)
      })
    })

    describe.each<{
      how: string
      work: (client: PostgresTransactionClient) => Promise<unknown>
      isServerDown: boolean
      end?: 'commit'
      times: Times
    }>([
      {
        how: 'and begins another, and the server then goes away',
        work: async client => client.query(`${UNCLEAR}commit and chain`),
        isServerDown: true,
        times: Times.once()
      },
      {
        how: "and begins another, and the connection is lost before the bus' own commit",
        work: async client => client.query(`${UNCLEAR}commit and chain`),
        isServerDown: false,
        end: 'commit',
        times: Times.once()
      },
      {
        how: 'and the connection is lost while the server is still running that',
        work: async client => {
          const { rows } = await client.query<{ pid: number }>(
            'select pg_backend_pid() as pid'
          )
          client
            .query(`${UNCLEAR}select pg_sleep(1); commit`)
            .catch(() => undefined)
          await waitFor(
            `select 1 from pg_stat_activity where pid = $1 and wait_event = 'PgSleep'`,
            rows[0].pid
          )
        },
        isServerDown: false,
        times: Times.once()
      },
      {
        how: 'or only has the word in a string, and the server then goes away',
        work: async client => client.query("select 'commit'"),
        isServerDown: true,
        times: Times.never()
      }
    ])('$how', ({ work, isServerDown, end, times }) => {
      const messageId = randomUUID()
      let logger: IMock<Logger>

      beforeAll(async () => {
        ;({ logger } = await workThenLoseConnection(
          messageId,
          work,
          isServerDown,
          end
        ))
      })

      it('should log an error only if the message may be lost', () => {
        logger.verify(
          l =>
            l.error(
              It.is<string>(message => LOST.test(message)),
              It.is<Record<string, unknown>>(
                context => context.messageId === messageId
              )
            ),
          times
        )
      })
    })

    describe('in a query that exceeds the query_timeout of the pool', () => {
      const messageId = randomUUID()
      let sut: PostgresPersistence
      const errors: unknown[] = []

      beforeAll(async () => {
        ;({ sut } = createSut(new Pool({ ...connection, query_timeout: 500 })))
        const { transaction, client } = await begin(sut, messageId)
        const { rows } = await client.query<{ pid: number }>(
          'select pg_backend_pid() as pid'
        )
        const context = { transaction }
        for (const run of [
          async () => client.query(`${UNCLEAR}commit; select pg_sleep(1.5)`),
          async () => write(context, messageId),
          async () => write(context, messageId)
        ]) {
          errors.push(await run().catch((e: unknown) => e))
          if (errors.length === 2) {
            while (await isSleeping(rows[0].pid)) {
              await pool.query('select pg_sleep(0.05)')
            }
          }
        }
        await transaction.rollback()
      })

      afterAll(async () => sut.dispose())

      it('should not commit what the handler runs later by itself', async () => {
        expect(errors).toMatchObject([
          { message: 'Query read timeout' },
          { message: 'Query read timeout' },
          { name: 'Error', messageName: undefined }
        ])
        expect(errors[2]).toBeInstanceOf(TransactionEndedEarly)
        expect(await countWrites(messageId)).toEqual(0)
      })
    })

    describe.each<{ how: string; sql: string; hasStatus?: boolean }>([
      { how: 'and begins another', sql: `${UNCLEAR}commit and chain` },
      {
        how: 'in a query that goes on',
        sql: `${UNCLEAR}commit; select pg_sleep(30)`
      },
      {
        how: "on a pg that can't tell",
        sql: `${UNCLEAR}commit`,
        hasStatus: false
      }
    ])('$how, and its connection is then lost', ({ sql, hasStatus = true }) => {
      const messageId = randomUUID()
      let sut: PostgresPersistence
      let error: unknown

      beforeAll(async () => {
        ;({ sut } = createSut(
          hasStatus ? undefined : poolWithoutStatus(undefined)
        ))
        const { transaction, client } = await begin(sut, messageId)
        const { rows } = await client.query<{ pid: number }>(
          'select pg_backend_pid() as pid'
        )
        const query = client.query(sql).catch(() => undefined)
        await waitFor(inboxRecord, messageId)
        await pool.query('select pg_terminate_backend($1, 5000)', [rows[0].pid])
        await query
        error = await transaction.rollback().catch((e: unknown) => e)
      })

      afterAll(async () => sut.dispose())

      it('should reject the rollback, but let another process handle the retry', async () => {
        expect(error).toBeInstanceOf(Error)
        expect(await isHandledElsewhere(messageId)).toEqual(true)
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

      describe.each([
        { how: 'runs a commit', sql: 'commit', writes: 1 },
        {
          how: 'commits in a way that is not refused, then fails',
          sql: `${UNCLEAR}commit`,
          writes: 2
        }
      ])('and a handler $how', ({ sql, writes }) => {
        let value: string

        beforeAll(async () => {
          value = await harness.run(async (ctx, attempt) => {
            if (attempt === 1) {
              await postgresTransaction(ctx).query(sql)
              throw new Error('Handler failed')
            }
          })
        })

        it('should handle the retry, and send its event once', async () => {
          expect(harness.attempts.get(value)).toEqual(2)
          expect(harness.timesPublished(value)).toEqual(1)
          expect(await countWrites(value)).toEqual(writes)
        })

        it('should log what was kept', () => {
          harness.verifyLogged(value, Times.exactly(writes - 1))
        })
      })
    }
  )
})
