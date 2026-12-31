import {
  Bus,
  BusInstance,
  causedBy,
  deadLetter,
  HandlerContext,
  handlerFor,
  InMemoryQueue,
  Logger,
  PersistenceTransaction,
  retry
} from '@node-ts/bus-core'
import { UnreliableServer } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Connection, Pool, PoolClient, Query, QueryResult } from 'pg'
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
  sql: string
): Promise<QueryResult> =>
  new Promise((resolve, reject) => {
    client.query(sql, (error: Error | undefined, result) =>
      error ? reject(error) : resolve(result)
    )
  })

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
        async client => queryWithCallback(client, 'abort')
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

    describe('and a handler catches the error of a statement that is refused', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async ctx =>
          postgresTransaction(ctx)
            .query('commit')
            .catch(() => undefined)
        )
      })

      it('should go on with the transaction', () => {
        expect(harness.attempts.get(value)).toEqual(1)
      })

      itShouldBeHandledOnce(() => value)
    })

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
          queryWithCallback(postgresTransaction(ctx), `${UNCLEAR}commit`)
      ],
      [
        'commits it with an object that has other text than it sends',
        2,
        async ctx =>
          new Promise((resolve, reject) => {
            const query = new Query('select 1', error =>
              error ? reject(error) : resolve(undefined)
            )
            postgresTransaction(ctx).query(
              Object.assign(query, {
                submit: (sender: Connection) =>
                  (sender as unknown as { query(sql: string): void }).query(
                    'commit'
                  )
              })
            )
          })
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
        run: async (client: PostgresTransactionClient, sql: string) =>
          client.query(sql)
      },
      { how: 'a callback', run: queryWithCallback }
    ])(
      'and a handler commits it in a query that then fails, and catches the error of $how',
      ({ run }) => {
        let value: string
        let error: unknown

        const commitAndFail = async (ctx: Context) =>
          run(postgresTransaction(ctx), `${UNCLEAR}commit; select 1 / 0`).catch(
            () => undefined
          )

        beforeAll(async () => {
          value = await harness.run(async (ctx, attempt) => {
            if (attempt === 1) {
              await commitAndFail(ctx)
            }
          })
          error = await harness.bus
            .transaction(commitAndFail)
            .catch((e: unknown) => e)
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

    describe('and a handler commits it and leaves another open, then fails', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            await postgresTransaction(ctx).query(`${UNCLEAR}commit; begin`)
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
    const messageIds = { serverRestarts: randomUUID(), loses: randomUUID() }
    const createSut = (persistencePool?: Pool): PostgresPersistence => {
      const sut = new PostgresPersistence(
        { connection, schemaName },
        persistencePool
      )
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      return sut
    }
    const begin = async (sut: PostgresPersistence, messageId: string) => {
      const transaction = await sut.beginTransaction()
      const isRecorded = await transaction.recordIncomingMessage!(
        'endpoint',
        messageId
      )
      return { transaction, isRecorded }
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

    beforeAll(async () => {
      other = createSut()
      await other.provision({ workflows: [], dryRun: false })
    })

    afterAll(async () => other.dispose())

    describe('and the server then restarts', () => {
      const { hostname, port } = new URL(connection.connectionString)
      const server = new UnreliableServer({
        host: hostname,
        port: Number(port || 5432)
      })
      let sut: PostgresPersistence
      let rollbackError: unknown

      beforeAll(async () => {
        const address = await server.listen()
        const url = new URL(connection.connectionString)
        url.hostname = address.host
        url.port = String(address.port)
        sut = createSut(new Pool({ connectionString: url.toString() }))
        const { transaction } = await begin(sut, messageIds.serverRestarts)
        await postgresTransaction({ transaction })
          .query(`${UNCLEAR}commit`)
          .catch(() => undefined)
        server.mode = 'down'
        server.drop()
        rollbackError = await transaction.rollback().catch((e: unknown) => e)
      })

      afterAll(async () => {
        await sut.dispose()
        await server.close()
      })

      it('should reject the rollback, but let another process handle the retry', async () => {
        expect(rollbackError).toBeInstanceOf(Error)
        expect(await isHandledElsewhere(messageIds.serverRestarts)).toEqual(
          true
        )
      })
    })

    describe('and its connection is lost before the bus can tell', () => {
      let sut: PostgresPersistence
      let transaction: PersistenceTransaction
      let commitError: unknown

      beforeAll(async () => {
        sut = createSut()
        ;({ transaction } = await begin(sut, messageIds.loses))
        const client = postgresTransaction({ transaction })
        const { rows } = await client.query<{ pid: number }>(
          'select pg_backend_pid() as pid'
        )
        await queryWithCallback(client, `${UNCLEAR}commit`)
        await pool.query('select pg_terminate_backend($1, 5000)', [rows[0].pid])
        commitError = await transaction.commit().catch((e: unknown) => e)
      })

      afterAll(async () => sut.dispose())

      it('should reject the commit, but let another process handle the retry', async () => {
        expect(commitError).toBeInstanceOf(TransactionEndedEarly)
        expect(await isHandledElsewhere(messageIds.loses)).toEqual(true)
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
