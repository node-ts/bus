import {
  Bus,
  BusInstance,
  deadLetter,
  HandlerContext,
  handlerFor,
  InMemoryQueue,
  Logger,
  LoggerFactory,
  retry,
  sleep,
  TransactionContext,
  TransactionNotActive,
  TransactionRolledBack
} from '@node-ts/bus-core'
import { UnreliableServer } from '@node-ts/bus-test'
import { createPool, Pool } from 'mysql2/promise'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Mock } from 'typemoq'
import { messageTypes, RunTask, TaskRan, TestWorkflow } from '../test'
import { TransactionEndedEarly, TransactionStatementRefused } from './error'
import { MysqlConfiguration } from './mysql-configuration'
import { MysqlPersistence } from './mysql-persistence'
import { mysqlTransaction } from './mysql-transaction'
import { createTestPool, mysqlUrl, queryRows } from './test/mysql-url'
import { recordLogs } from './test/record-logs'

jest.setTimeout(60_000)

const databaseName = 'bus_transaction_tests'
const ordersTable = `${databaseName}.orders`
const stockTable = `${databaseName}.stock`

/**
 * What a handler does after it wrote an order and published an event, given how many times it was called for the message
 */
type Work = (
  ctx: Pick<HandlerContext, 'transaction'>,
  attempt: number
) => Promise<unknown>

const loggerFactory = () => Mock.ofType<Logger>().object

const connection = { uri: mysqlUrl }

describe('MysqlPersistence', () => {
  let mysql: Pool

  beforeAll(async () => {
    mysql = createTestPool()
    await mysql.query(`drop database if exists ${databaseName}`)
    await mysql.query(`create database ${databaseName}`)
    await mysql.query(
      `create table ${ordersTable} (id varchar(64) not null, attempt int not null) engine = InnoDB`
    )
    await mysql.query(
      `create table ${stockTable} (id int not null primary key, sold int not null) engine = InnoDB`
    )
    await mysql.query(
      `insert into ${stockTable} values (1, 0), (2, 0), (3, 0), (4, 0)`
    )
    await mysql.query(
      `create procedure ${databaseName}.commit_and_begin() begin commit; start transaction; end`
    )
    await mysql.query(
      `create procedure ${databaseName}.read_stock() begin select * from ${stockTable}; end`
    )
    // It waits for whoever locked the row, whatever the session's limit is
    await mysql.query(
      `create procedure ${databaseName}.sell_and_commit() begin
        set session innodb_lock_wait_timeout = 50;
        update ${stockTable} set sold = sold + 1 where id = 4;
        commit;
      end`
    )
    await mysql.query(
      `create procedure ${databaseName}.sell() begin update ${stockTable} set sold = sold + 1 where id = 4; end`
    )
  })

  afterAll(async () => {
    await mysql.query(`drop database if exists ${databaseName}`)
    await mysql.end()
  })

  const countOrders = async (id: string): Promise<number> => {
    const rows = await queryRows(
      mysql,
      `select 1 from ${ordersTable} where id = ?`,
      [id]
    )
    return rows.length
  }

  const insertOrder = async (
    ctx: Pick<HandlerContext, 'transaction'>,
    id: string,
    attempt = 1
  ) =>
    mysqlTransaction(ctx).execute(
      `insert into ${ordersTable} (id, attempt) values (?, ?)`,
      [id, attempt]
    )

  /**
   * Runs a bus whose handler writes an order, publishes an event, then does some work of the test's
   */
  const createHarness = (
    configuration: MysqlConfiguration = { connection, databaseName },
    maxAttempts = 3,
    pool?: Pool,
    createLogger: LoggerFactory = loggerFactory
  ) => {
    const works = new Map<string, Work>()
    const attempts = new Map<string, number>()
    const published: string[] = []
    const errors = new Map<string, unknown[]>()
    const events = new EventEmitter()
    const queue = new InMemoryQueue({ receiveTimeoutMs: 100 })
    const bus: BusInstance = Bus.configure()
      .withMessageTypes(messageTypes)
      .withLogger(createLogger)
      .withTransport(queue)
      .withPersistence(new MysqlPersistence(configuration, pool))
      .withOutbox()
      .withConcurrency(8)
      .withRecoverability(({ failedAttempts, error, message }) => {
        const { value } = message as RunTask
        errors.set(value, [...(errors.get(value) ?? []), error])
        return failedAttempts < maxAttempts ? retry(0) : deadLetter()
      })
      .withHandler(
        handlerFor(RunTask, async ({ value }, _attributes, ctx) => {
          const attempt = (attempts.get(value) ?? 0) + 1
          attempts.set(value, attempt)
          await insertOrder(ctx, value, attempt)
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

    return {
      bus,
      queue,
      events,
      attempts,
      errors,
      timesPublished: (value: string) =>
        published.filter(v => v === value).length,
      start: async () => {
        await bus.initialize()
        await bus.start()
      },
      send: async (work: Work, value: string = randomUUID()) => {
        works.set(value, work)
        await bus.send(new RunTask(value), { messageId: value })
        return value
      },
      /**
       * Sends a command whose handler does `work`, and waits until it's settled for good
       */
      run: async (work: Work): Promise<string> => {
        const value = randomUUID()
        works.set(value, work)
        await bus.send(new RunTask(value), { messageId: value })
        await queue.idle()
        return value
      }
    }
  }

  describe('when a handler has not awaited a query yet', () => {
    /**
     * Runs a handler in a process of its own, which an unhandled rejection ends
     */
    const run = async (first: string, second: string) =>
      promisify(execFile)(process.execPath, [
        join(__dirname, 'test', 'unawaited-query.mts'),
        mysqlUrl,
        databaseName,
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
        how: 'and it is a call of a procedure that commits',
        first: `call ${databaseName}.commit_and_begin()`,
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
        result = await run('select nonsense', 'select 1')
      })

      it('should be reported as unhandled', () => {
        expect(result.exitCode).toEqual(1)
        expect(result.stderr).toContain("Unknown column 'nonsense'")
      })
    })
  })

  describe('when handlers use its transaction', () => {
    const harness = createHarness()

    beforeAll(harness.start)
    afterAll(async () => harness.bus.dispose())

    const itShouldBeHandledOnce = (get: () => string): void => {
      it('should keep what one attempt wrote, and send its event once', async () => {
        expect(await countOrders(get())).toEqual(1)
        expect(harness.timesPublished(get())).toEqual(1)
      })
    }

    const itShouldKeepNothing = (get: () => string): void => {
      it('should keep and send nothing', async () => {
        expect(await countOrders(get())).toEqual(0)
        expect(harness.timesPublished(get())).toEqual(0)
      })
    }

    describe('and it succeeds', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async () => undefined)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and it fails once', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (_ctx, attempt) => {
          if (attempt === 1) {
            throw new Error('Handler failed')
          }
        })
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and a handler catches the error of a statement that only undid itself', () => {
      let value: string
      let codes: unknown[]

      beforeAll(async () => {
        codes = []
        value = await harness.run(async ctx => {
          for (const sql of [
            `insert into ${stockTable} values (1, 0)`,
            'select nonsense'
          ]) {
            await mysqlTransaction(ctx)
              .query(sql)
              .catch(({ errno }: { errno: number }) => codes.push(errno))
          }
        })
      })

      it('should go on with the transaction', () => {
        expect(codes).toEqual([1062, 1054])
        expect(harness.attempts.get(value)).toEqual(1)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and a statement with a value fails', () => {
      const secret = `secret-${randomUUID()}`
      let error: unknown

      beforeAll(async () => {
        await harness.run(async ctx => {
          error = await mysqlTransaction(ctx)
            .query('select nonsense, ?', [secret])
            .catch((e: unknown) => e)
        })
      })

      it('should not have the value on the error', () => {
        expect(error).toMatchObject({ sql: 'select nonsense, ?' })
        expect(JSON.stringify(error)).not.toContain(secret)
      })
    })

    describe.each([
      'commit',
      ' COMMIT and chain',
      '/* traced */ commit',
      '-- traced\n# twice\n begin',
      'rollback',
      'begin',
      'start transaction'
    ])('and a handler runs "%s"', sql => {
      let value: string
      let error: unknown

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            error = await mysqlTransaction(ctx)
              .query({ sql })
              .catch((e: unknown) => e)
            throw error
          }
        })
      })

      it('should refuse it, with what to do instead', () => {
        expect(error).toBeInstanceOf(TransactionStatementRefused)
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

        const endTransaction = async (
          ctx: Pick<HandlerContext, 'transaction'>
        ) =>
          mysqlTransaction(ctx)
            .query(statement)
            .catch(() => undefined)

        beforeAll(async () => {
          value = await harness.run(async (ctx, attempt) => {
            if (attempt === 1) {
              await endTransaction(ctx)
              laterError = await insertOrder(ctx, later).catch(
                (e: unknown) => e
              )
            }
          })
          error = await harness.bus
            .transaction(endTransaction)
            .catch((e: unknown) => e)
        })

        it('should run nothing after it, and fail the message', async () => {
          expect(await countOrders(later)).toEqual(0)
          expect(laterError).toBeInstanceOf(TransactionStatementRefused)
          expect(harness.errors.get(value)).toEqual([
            expect.any(TransactionStatementRefused)
          ])
        })

        itShouldBeHandledOnce(() => value)

        it('should fail a bus.transaction() too', () => {
          expect(error).toBeInstanceOf(TransactionStatementRefused)
        })
      }
    )

    describe('and a handler runs statements that could commit it, but do not', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async ctx => {
          const client = mysqlTransaction(ctx)
          await client.query('savepoint before_all')
          await client.query('set @total = 1')
          await client.query(`call ${databaseName}.read_stock()`)
          await client.query(
            `create temporary table ${databaseName}.totals (id int)`
          )
          await client.query(`drop temporary table ${databaseName}.totals`)
          await client.query('rollback to savepoint before_all')
          await client.query('release savepoint before_all')
        })
      })

      it('should go on with the transaction', () => {
        expect(harness.attempts.get(value)).toEqual(1)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and work that ran a statement that commits and returns rows fails', () => {
      const value = randomUUID()
      let error: unknown

      beforeAll(async () => {
        error = await harness.bus
          .transaction(async ctx => {
            await ctx.publish(new TaskRan(value))
            await mysqlTransaction(ctx)
              .query(`analyze table ${stockTable}`)
              .catch(() => undefined)
          })
          .catch((e: unknown) => e)
        await harness.queue.idle()
      })

      it('should not store or send its messages', async () => {
        expect(error).toBeInstanceOf(TransactionEndedEarly)
        expect(harness.timesPublished(value)).toEqual(0)
        const stored = await queryRows(
          mysql,
          `select 1 from ${databaseName}.bus_outgoing_messages where message like ?`,
          [`%${value}%`]
        )
        expect(stored).toEqual([])
      })
    })

    describe('and a handler goes back to a savepoint', () => {
      const rolledBack = randomUUID()
      let value: string

      beforeAll(async () => {
        value = await harness.run(async ctx => {
          const client = mysqlTransaction(ctx)
          await client.query('savepoint before_order')
          await insertOrder(ctx, rolledBack)
          await client.query('rollback to savepoint before_order')
          await client.query('release savepoint before_order')
        })
      })

      it('should only undo what came after it', async () => {
        expect(await countOrders(rolledBack)).toEqual(0)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe.each<[string, Work]>([
      [
        'creates a table, which commits it, and catches nothing',
        async ctx =>
          mysqlTransaction(ctx).query(
            `create table if not exists ${databaseName}.side_effect (id int)`
          )
      ],
      [
        'runs a statement that commits it and then fails, and catches the error',
        async ctx =>
          mysqlTransaction(ctx)
            .query(`create table ${stockTable} (id int)`)
            .catch(() => undefined)
      ],
      [
        'runs a statement that commits it and returns rows',
        async ctx => mysqlTransaction(ctx).query(`analyze table ${stockTable}`)
      ],
      [
        'commits it in a comment that the server runs',
        async ctx => mysqlTransaction(ctx).query('/*! commit */')
      ],
      [
        'locks tables, which leaves the connection unable to use others',
        async ctx =>
          mysqlTransaction(ctx).query(`lock tables ${stockTable} write`)
      ],
      [
        'calls a procedure that commits it and begins another',
        async ctx =>
          mysqlTransaction(ctx).query(`call ${databaseName}.commit_and_begin()`)
      ],
      [
        'creates a table, and its connection is then killed',
        async ctx => {
          const client = mysqlTransaction(ctx)
          const [rows] = await client.query('select connection_id() as id')
          await client
            .query(
              `create table if not exists ${databaseName}.side_effect (id int)`
            )
            .catch(() => undefined)
          await mysql.query(`kill ${(rows as { id: number }[])[0].id}`)
        }
      ]
    ])('and a handler %s', (_, endTransaction) => {
      const later = randomUUID()
      let value: string
      let laterError: unknown

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            await endTransaction(ctx, attempt).catch(() => undefined)
            laterError = await insertOrder(ctx, later).catch((e: unknown) => e)
          }
        })
      })

      it('should run nothing after it, and fail the message', async () => {
        expect(await countOrders(later)).toEqual(0)
        expect(laterError).toBeInstanceOf(TransactionEndedEarly)
        expect(harness.errors.get(value)).toEqual([
          expect.any(TransactionEndedEarly)
        ])
        expect(laterError).toMatchObject({ messageName: RunTask.NAME })
      })

      it('should handle the retry, rather than skip it as handled', async () => {
        expect(harness.attempts.get(value)).toEqual(2)
        expect(harness.timesPublished(value)).toEqual(1)
      })

      it('should keep what each attempt wrote', async () => {
        expect(await countOrders(value)).toEqual(2)
      })
    })

    describe('and handlers of two messages deadlock', () => {
      let values: string[]

      beforeAll(async () => {
        const isLocked = [
          Promise.withResolvers<void>(),
          Promise.withResolvers<void>()
        ]
        const sell = async (
          ctx: Pick<HandlerContext, 'transaction'>,
          id: number
        ) =>
          mysqlTransaction(ctx).execute(
            `update ${stockTable} set sold = sold + 1 where id = ?`,
            [id]
          )
        const crossing =
          (first: number, second: number): Work =>
          async (ctx, attempt) => {
            await sell(ctx, first)
            isLocked[first - 1].resolve()
            if (attempt === 1) {
              await isLocked[second - 1].promise
            }
            await sell(ctx, second)
          }
        values = [
          await harness.send(crossing(1, 2)),
          await harness.send(crossing(2, 1))
        ]
        await harness.queue.idle()
      })

      it('should retry the one that the database rolled back', () => {
        expect(values.map(value => harness.attempts.get(value)).sort()).toEqual(
          [1, 2]
        )
      })

      it('should do the work of both once', async () => {
        const sold = await queryRows(
          mysql,
          `select sold from ${stockTable} where id in (1, 2)`
        )
        expect(sold).toEqual([{ sold: 2 }, { sold: 2 }])
        for (const value of values) {
          expect(await countOrders(value)).toEqual(1)
          expect(harness.timesPublished(value)).toEqual(1)
        }
      })
    })

    describe('and a handler catches a deadlock', () => {
      const later = randomUUID()
      let value: string
      let errors: unknown[]

      beforeAll(async () => {
        errors = []
        // The victim is the one that changed the fewest rows
        const other = await mysql.getConnection()
        await other.query('start transaction')
        await other.query(
          `insert into ${ordersTable} (id, attempt) values ${Array(50).fill("('other', 1)").join(', ')}`
        )
        await other.query(`update ${stockTable} set sold = 9 where id = 3`)
        value = await harness.run(async (ctx, attempt) => {
          if (attempt > 1) {
            return
          }
          const client = mysqlTransaction(ctx)
          await client.query(`update ${stockTable} set sold = 9 where id = 4`)
          const blocked = client
            .query(`update ${stockTable} set sold = 9 where id = 3`)
            .catch((e: unknown) => errors.push(e))
          await sleep(200)
          await other.query(`update ${stockTable} set sold = 9 where id = 4`)
          await blocked
          // Would be committed by itself, as the connection has no transaction any more
          await insertOrder(ctx, later).catch((e: unknown) => errors.push(e))
        })
        await other.query('rollback')
        other.release()
      })

      it('should run nothing after it, and fail the message', async () => {
        expect(await countOrders(later)).toEqual(0)
        expect(errors).toEqual([
          expect.objectContaining({ errno: 1213 }),
          expect.any(TransactionRolledBack)
        ])
        expect(harness.errors.get(value)).toEqual([
          expect.any(TransactionRolledBack)
        ])
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and its connection is killed', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async (ctx, attempt) => {
          if (attempt === 1) {
            const [rows] = await mysqlTransaction(ctx).query(
              'select connection_id() as id'
            )
            const [{ id }] = rows as { id: number }[]
            await mysql.query(`kill ${id}`)
          }
        })
      })

      it('should fail the message, and handle it again on another', () => {
        expect(harness.attempts.get(value)).toEqual(2)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and several copies of a message arrive at once', () => {
      const value = randomUUID()

      beforeAll(async () => {
        await Promise.all(
          Array.from({ length: 6 }, async () =>
            harness.send(async () => sleep(100), value)
          )
        )
        await harness.queue.idle()
      })

      it('should handle one', () => {
        expect(harness.attempts.get(value)).toEqual(1)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and the copy that the others wait for fails', () => {
      const value = randomUUID()

      beforeAll(async () => {
        await Promise.all(
          Array.from({ length: 6 }, async () =>
            harness.send(async (_ctx, attempt) => {
              await sleep(300)
              if (attempt <= 2) {
                throw new Error('Handler failed')
              }
            }, value)
          )
        )
        await harness.queue.idle()
      })

      // MySQL ends all but one of those that wait with a deadlock
      it('should handle one of the others, and fail none of them', () => {
        expect(harness.attempts.get(value)).toEqual(3)
        expect(harness.errors.get(value)).toHaveLength(2)
      })

      itShouldBeHandledOnce(() => value)
    })

    describe('and another handler of the message fails every time', () => {
      let value: string

      beforeAll(async () => {
        value = await harness.run(async () => {
          throw new Error('Handler failed')
        })
      })

      itShouldKeepNothing(() => value)
    })

    describe('and bus.transaction() writes with it', () => {
      const values = [randomUUID(), randomUUID()]
      let context: TransactionContext
      let lateErrors: unknown[]

      beforeAll(async () => {
        lateErrors = []
        for (const value of values) {
          await harness.bus
            .transaction(async ctx => {
              context = ctx
              const { execute } = mysqlTransaction(ctx)
              await insertOrder(ctx, value)
              await ctx.publish(new TaskRan(value))
              if (value === values[1]) {
                throw new Error('Work failed')
              }
              return execute
            })
            .then(async execute =>
              execute('select 1').catch((e: unknown) => lateErrors.push(e))
            )
            .catch(() => undefined)
        }
        try {
          mysqlTransaction(context)
        } catch (error) {
          lateErrors.push(error)
        }
        await harness.queue.idle()
      })

      it('should keep what it wrote if it resolves', async () => {
        expect(await countOrders(values[0])).toEqual(1)
        expect(harness.timesPublished(values[0])).toEqual(1)
      })

      itShouldKeepNothing(() => values[1])

      it('should not give out or run its client once it has ended', () => {
        expect(lateErrors).toEqual([
          expect.any(TransactionNotActive),
          expect.any(TransactionNotActive)
        ])
      })
    })
  })

  describe('when many messages, some of them twice, change the same rows in any order', () => {
    const NUM_MESSAGES = 150
    const harness = createHarness({ connection, databaseName }, 50)
    let before: number
    let after: number
    let values: string[]

    const readSold = async () => {
      const [{ sold }] = await queryRows<{ sold: string }>(
        mysql,
        `select sum(sold) as sold from ${stockTable}`
      )
      return Number(sold)
    }

    beforeAll(async () => {
      await harness.start()
      before = await readSold()
      const work: Work = async ctx => {
        const ids = [1, 2, 3, 4].sort(() => Math.random() - 0.5).slice(0, 2)
        for (const id of ids) {
          await mysqlTransaction(ctx).query(
            `update ${stockTable} set sold = sold + 1 where id = ?`,
            [id]
          )
        }
      }
      values = Array.from({ length: NUM_MESSAGES }, () => randomUUID())
      const copies = values.flatMap((value, index) =>
        index % 3 === 0 ? [value, value] : [value]
      )
      await Promise.all(copies.map(async value => harness.send(work, value)))
      await harness.queue.idle()
      after = await readSold()
    })

    afterAll(async () => harness.bus.dispose())

    it('should do the work of each once', async () => {
      expect(after - before).toEqual(NUM_MESSAGES * 2)
      const orders = await queryRows<{ id: string }>(
        mysql,
        `select id from ${ordersTable} where id in (?)`,
        [values]
      )
      expect(orders.map(({ id }) => id).sort()).toEqual([...values].sort())
    })

    it('should send the event of each once', () => {
      expect(values.map(harness.timesPublished)).toEqual(values.map(() => 1))
    })
  })

  describe('when the database restarts while messages are handled', () => {
    const { hostname, port } = new URL(mysqlUrl)
    const server = new UnreliableServer({
      host: hostname,
      port: Number(port || 3306)
    })
    let harness: ReturnType<typeof createHarness>
    let values: string[]

    beforeAll(async () => {
      const address = await server.listen()
      const url = new URL(mysqlUrl)
      url.hostname = address.host
      url.port = String(address.port)
      harness = createHarness(
        { connection: { uri: url.href }, databaseName },
        1_000
      )
      await harness.start()
      const isHandling = Promise.withResolvers<void>()
      values = []
      for (let i = 0; i < 20; i++) {
        values.push(
          await harness.send(async () => {
            isHandling.resolve()
            await sleep(100)
          })
        )
      }
      await isHandling.promise
      server.mode = 'down'
      server.drop()
      await sleep(1_000)
      server.mode = 'up'
      await harness.queue.idle()
    })

    afterAll(async () => {
      await harness.bus.dispose()
      await server.close()
    })

    it('should handle each once it is back', async () => {
      for (const value of values) {
        expect(await countOrders(value)).toEqual(1)
        expect(harness.timesPublished(value)).toBeGreaterThanOrEqual(1)
      }
    })
  })

  describe('when the database is lost after a statement committed the transaction', () => {
    const messageId = randomUUID()
    const logs = recordLogs()
    let error: unknown

    beforeAll(async () => {
      const { hostname, port } = new URL(mysqlUrl)
      const server = new UnreliableServer({
        host: hostname,
        port: Number(port || 3306)
      })
      const address = await server.listen()
      const url = new URL(mysqlUrl)
      url.hostname = address.host
      url.port = String(address.port)
      const sut = new MysqlPersistence({
        connection: { uri: url.href },
        databaseName
      })
      sut.prepare({ loggerFactory: logs.loggerFactory })
      const transaction = await sut.beginTransaction({
        messageName: RunTask.NAME
      })
      await transaction.recordIncomingMessage('orders', messageId)
      await mysqlTransaction({ transaction })
        .query(`analyze table ${stockTable}`)
        .catch(() => undefined)
      server.mode = 'down'
      server.drop()
      error = await transaction.commit().catch((e: unknown) => e)
      await sut.dispose()
      await server.close()
    })

    it('should fail, and log which message may be lost', () => {
      expect(error).toBeInstanceOf(TransactionEndedEarly)
      const [log, ...others] = logs.holding(messageId)
      expect(others).toEqual([])
      expect(log).toMatch(/^error .* the message is lost/)
      expect(log).toContain(RunTask.NAME)
    })
  })

  describe('when the connection is lost while a procedure is running', () => {
    const { hostname, port } = new URL(mysqlUrl)
    const server = new UnreliableServer({
      host: hostname,
      port: Number(port || 3306)
    })
    const url = new URL(mysqlUrl)

    beforeAll(async () => {
      const address = await server.listen()
      url.hostname = address.host
      url.port = String(address.port)
    })

    afterAll(async () => server.close())

    /**
     * Locks the row that the procedures change
     * @returns what lets go of it
     */
    const lockStock = async () => {
      const holder = await mysql.getConnection()
      await holder.query('start transaction')
      await holder.query(
        `select sold from ${stockTable} where id = 4 for update`
      )
      return async () => {
        await holder.query('rollback')
        holder.release()
      }
    }

    /**
     * Drops the connection once a procedure waits for the row. The server goes on running it.
     */
    const dropWhileWaiting = async () => {
      let waiting: unknown[] = []
      while (waiting.length === 0) {
        // The table is only brought up to date if nothing has read it for 100 ms
        await sleep(200)
        waiting = await queryRows(
          mysql,
          "select 1 from information_schema.innodb_trx where trx_state = 'LOCK WAIT'"
        )
      }
      server.drop()
    }

    describe('and the procedure then commits', () => {
      const logs = recordLogs()
      let harness: ReturnType<typeof createHarness>
      let value: string

      beforeAll(async () => {
        const pool = createPool({ uri: url.href })
        // Less than the procedure takes to end
        pool.pool.on('connection', session =>
          session.query('set session innodb_lock_wait_timeout = 1')
        )
        harness = createHarness(
          { connection: {}, databaseName },
          3,
          pool,
          logs.loggerFactory
        )
        await harness.start()
        const unlock = await lockStock()
        value = await harness.send(async (ctx, attempt) => {
          if (attempt === 1) {
            await mysqlTransaction(ctx).query(
              `call ${databaseName}.sell_and_commit()`
            )
          }
        })
        await dropWhileWaiting()
        await sleep(3_000)
        await unlock()
        await harness.queue.idle()
      })

      afterAll(async () => harness.bus.dispose())

      it('should handle the retry, rather than skip it as handled', () => {
        expect(harness.attempts.get(value)).toEqual(2)
        expect(harness.timesPublished(value)).toEqual(1)
      })

      it('should log that what was written was kept', () => {
        expect(logs.holding("A handler ended the bus' transaction")).toEqual([
          expect.stringContaining(value)
        ])
      })
    })

    describe('and another copy of the message is handled meanwhile', () => {
      const messageId = randomUUID()
      const endpoint = 'orders'
      let sut: MysqlPersistence
      let recorded: boolean[]

      beforeAll(async () => {
        sut = new MysqlPersistence({
          connection: { uri: url.href },
          databaseName
        })
        const other = new MysqlPersistence({ connection, databaseName })
        sut.prepare({ loggerFactory })
        other.prepare({ loggerFactory })

        const unlock = await lockStock()
        const lost = await sut.beginTransaction()
        recorded = [await lost.recordIncomingMessage(endpoint, messageId)]
        const call = mysqlTransaction({ transaction: lost })
          .query(`call ${databaseName}.sell()`)
          .catch(() => undefined)
        await dropWhileWaiting()
        await call
        await unlock()

        const copy = await other.beginTransaction()
        recorded.push(await copy.recordIncomingMessage(endpoint, messageId))
        const rollback = lost.rollback().catch(() => undefined)
        await sleep(500)
        await copy.commit()
        await rollback

        const later = await other.beginTransaction()
        recorded.push(await later.recordIncomingMessage(endpoint, messageId))
        await later.rollback()
        await other.dispose()
      })

      afterAll(async () => sut.dispose())

      it("should keep the copy's inbox record", () => {
        expect(recorded).toEqual([true, true, false])
      })
    })
  })

  describe('when a workflow message matches no instance in its transaction, with a pool of one connection', () => {
    let isHandled: boolean

    beforeAll(async () => {
      const events = new EventEmitter()
      const bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withLogger(loggerFactory)
        .withTransport(new InMemoryQueue({ receiveTimeoutMs: 100 }))
        // The transaction holds the only connection, so a query on the pool while it's open would never run
        .withPersistence(
          new MysqlPersistence({
            connection: { ...connection, connectionLimit: 1 },
            databaseName
          })
        )
        .withOutbox()
        .withWorkflow(TestWorkflow)
        .withAutoProvision()
        .withMiddleware({
          incoming: async (_context, next) => {
            await next()
            events.emit('handled')
          }
        })
        .build()
      await bus.initialize()
      await bus.start()
      const handled = once(events, 'handled')
      await bus.publish(new TaskRan(randomUUID()))
      await handled
      isHandled = true
      await bus.dispose()
    })

    it('should look for one in the transaction', () => {
      expect(isHandled).toEqual(true)
    })
  })
})
