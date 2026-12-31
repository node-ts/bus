import {
  Logger,
  OutgoingMessage,
  PersistenceTransaction,
  sleep,
  WorkflowStatus
} from '@node-ts/bus-core'
import {
  inboxTests,
  outboxTests,
  scheduledMessageRoundTripTests,
  workflowKeyTests,
  workflowStateRoundTripTests
} from '@node-ts/bus-test'
import { createPool, Pool, PoolOptions } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { Mock } from 'typemoq'
import { TestCommand, TestWorkflowState } from '../test'
import { DatabaseSettingNotSupported } from './error'
import { MysqlPersistence } from './mysql-persistence'
import { createTestPool, mysqlUrl, queryRows } from './test/mysql-url'

jest.setTimeout(30_000)

const databaseName = 'bus_session_tests'
const suiteDatabaseNames = {
  roundTrip: 'bus_session_round_trip_tests',
  scheduled: 'bus_session_scheduled_tests',
  outbox: 'bus_session_outbox_tests',
  inbox: 'bus_session_inbox_tests',
  unchecked: 'bus_session_unchecked_tests',
  // Named after the stores of workflowKeyTests
  keys: 'bus_session_keys',
  keysOutbox: 'bus_session_keys_outbox'
}

const workflows = [
  { workflowStateType: TestWorkflowState, lookupFields: ['property1'] }
]

/**
 * Creates a persistence on a pool of the application's, whose sessions have settings of its own
 */
const createSut = (
  database: string,
  sessionSettings: string[],
  options: PoolOptions = {}
): { sut: MysqlPersistence; pool: Pool } => {
  const connection = { uri: mysqlUrl, ...options }
  const pool = createPool(connection)
  pool.pool.on('connection', session =>
    sessionSettings.forEach(setting => session.query(setting))
  )
  const sut = new MysqlPersistence({ connection, databaseName: database }, pool)
  sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
  return { sut, pool }
}

const createState = (property1: string): TestWorkflowState =>
  Object.assign(new TestWorkflowState(), {
    $workflowId: randomUUID(),
    $status: WorkflowStatus.Running,
    $version: 0,
    property1
  })

const createMessage = (): OutgoingMessage => {
  const id = randomUUID()
  return {
    id,
    kind: 'send',
    message: { $name: TestCommand.NAME, $version: 0 },
    attributes: { messageId: id, attributes: {}, stickyAttributes: {} },
    headers: {},
    dueAt: new Date(Date.now() - 1_000)
  }
}

/**
 * Settings that change what the persistence's statements do, unless it says what it wants
 */
const UNUSUAL_SETTINGS = [
  'set session transaction isolation level serializable, read only',
  'set session completion_type = 1',
  'set session sql_safe_updates = 1',
  "set session sql_mode = 'ANSI,NO_BACKSLASH_ESCAPES'",
  'set session autocommit = 0',
  'set session unique_checks = 0',
  'set session innodb_lock_wait_timeout = 3600'
]

/**
 * Reads what the driver calls a BLOB, which is any long text, as bytes
 */
const typeCast: PoolOptions['typeCast'] = (field, next) =>
  field.type === 'BLOB' ? field.buffer() : next()

describe('MysqlPersistence', () => {
  let mysql: Pool

  beforeAll(async () => {
    mysql = createTestPool()
    for (const name of [databaseName, ...Object.values(suiteDatabaseNames)]) {
      await mysql.query(`drop database if exists ${name}`)
    }
    const { sut } = createSut(databaseName, [])
    await sut.provision({ workflows, dryRun: false })
    await sut.dispose()
  })

  afterAll(async () => {
    for (const name of [databaseName, ...Object.values(suiteDatabaseNames)]) {
      await mysql.query(`drop database if exists ${name}`)
    }
    await mysql.end()
  })

  describe.each<[string, string[], string | undefined]>([
    ['do not commit by themselves', ['set session autocommit = 0'], undefined],
    [
      'begin another transaction after each',
      ['set session completion_type = 1'],
      undefined
    ],
    [
      'have a transaction that the application left open',
      [],
      'start transaction with consistent snapshot'
    ]
  ])(
    'when the sessions of its pool %s',
    (_, sessionSettings, statementLeftOpen) => {
      const property1 = randomUUID()
      const message = createMessage()
      let sut: MysqlPersistence
      let other: MysqlPersistence
      let found: number[]
      let stored: unknown[]

      beforeAll(async () => {
        const created = createSut(databaseName, sessionSettings, {
          connectionLimit: 1
        })
        sut = created.sut
        other = createSut(databaseName, []).sut
        const find = async () =>
          (
            await sut.getWorkflowState({
              workflowStateType: TestWorkflowState,
              field: 'property1',
              value: property1,
              includeCompleted: false
            })
          ).length
        const leaveOpen = async () => {
          if (statementLeftOpen) {
            const connection = await created.pool.getConnection()
            await connection.query(statementLeftOpen)
            connection.release()
          }
        }

        await leaveOpen()
        found = [await find()]
        await leaveOpen()
        await other.saveWorkflowState(createState(property1))
        found.push(await find())
        await leaveOpen()
        await sut.saveWorkflowState(createState(property1))
        found.push(await find())

        await leaveOpen()
        const transaction = await sut.beginTransaction()
        await transaction.storeOutgoingMessages([message])
        await transaction.commit()
        stored = await queryRows(
          mysql,
          `select 1 from ${databaseName}.bus_outgoing_messages where id = ?`,
          [message.id]
        )
      })

      afterAll(async () => {
        await sut.dispose()
        await other.dispose()
      })

      it('should find what was saved since it last looked', () => {
        expect(found).toEqual([0, 1, 2])
      })

      it('should commit what it stores', () => {
        expect(stored).toHaveLength(1)
      })
    }
  )

  describe.each<[string, string[], PoolOptions]>([
    ['charset', [], { charset: 'latin1' }],
    ['charset', [], { charset: 'utf8' }],
    ['charset', [], { charset: 'big5' }],
    ['charset', ['set names latin1'], {}],
    ['charset', ["set session character_set_results = 'latin1'"], {}],
    ['charset', ["set session character_set_connection = 'latin1'"], {}],
    ['charset', ['set session character_set_results = binary'], {}],
    ['charset', ['set session character_set_connection = binary'], {}],
    ['sql_select_limit', ['set session sql_select_limit = 1'], {}]
  ])(
    'when the %s of its connections would lose data (%j, %j)',
    (setting, sessionSettings, options) => {
      let errors: unknown[]

      beforeAll(async () => {
        const { sut } = createSut(databaseName, sessionSettings, options)
        errors = []
        for (const start of [
          async () => sut.initialize({ workflows, verifyResources: true }),
          async () => sut.initialize({ workflows, verifyResources: false }),
          async () => sut.provision({ workflows, dryRun: false })
        ]) {
          errors.push(await start().catch((e: unknown) => e))
        }
        await sut.dispose()
      })

      it('should refuse to start, naming the setting', () => {
        expect(errors).toHaveLength(3)
        for (const error of errors) {
          expect(error).toBeInstanceOf(DatabaseSettingNotSupported)
          expect(error).toMatchObject({
            setting,
            message: expect.stringContaining(setting),
            help: expect.stringContaining(setting)
          })
        }
      })
    }
  )

  describe('when the sessions of its pool check neither unique nor foreign keys', () => {
    // An empty table is what MariaDB locks for its first insert
    const emptyDatabaseName = suiteDatabaseNames.unchecked
    const kinds = ['recording messages', 'storing messages', 'saving state']
    const waited = new Map<string, boolean>()

    beforeAll(async () => {
      const { sut } = createSut(emptyDatabaseName, [
        'set session unique_checks = 0',
        'set session foreign_key_checks = 0'
      ])
      await sut.provision({ workflows, dryRun: false })
      const writes: ((transaction: PersistenceTransaction) => unknown)[] = [
        async t => t.recordIncomingMessage!('endpoint', randomUUID()),
        async t => t.storeOutgoingMessages([createMessage()]),
        async t => t.saveWorkflowState(createState(randomUUID()))
      ]
      for (const [i, write] of writes.entries()) {
        const first = await sut.beginTransaction()
        const second = await sut.beginTransaction()
        await write(first)
        let isWaiting = true
        const written = Promise.resolve(write(second)).finally(() => {
          isWaiting = false
        })
        await Promise.race([written, sleep(1_000)])
        waited.set(kinds[i], isWaiting)
        // Without the lock of the first, the second goes on
        await first.rollback()
        await written
        await second.rollback()
      }
      await sut.dispose()
    })

    it.each(kinds)(
      'should not have one transaction wait for another when %s',
      kind => {
        expect(waited.get(kind)).toEqual(false)
      }
    )
  })

  describe('when the binary log has statements rather than rows', () => {
    let hasBinaryLog: boolean
    let error: unknown

    beforeAll(async () => {
      const [{ logBin }] = await queryRows<{ logBin: number }>(
        mysql,
        'select @@log_bin as logBin'
      )
      hasBinaryLog = logBin === 1
      const { sut } = createSut(databaseName, [
        "set session binlog_format = 'STATEMENT'"
      ])
      error = await sut
        .initialize({ workflows, verifyResources: true })
        .catch((e: unknown) => e)
      await sut.dispose()
    })

    it('should refuse to start if the server has a binary log', () => {
      expect(error instanceof DatabaseSettingNotSupported).toEqual(hasBinaryLog)
      if (hasBinaryLog) {
        expect(error).toMatchObject({ setting: 'binlog_format' })
      }
    })
  })

  describe('when many settings of its pool are unusual', () => {
    const createUnusualSut = (database: string) =>
      createSut(database, UNUSUAL_SETTINGS, { typeCast }).sut

    workflowStateRoundTripTests(createUnusualSut(suiteDatabaseNames.roundTrip))

    scheduledMessageRoundTripTests(
      createUnusualSut(suiteDatabaseNames.scheduled)
    )

    outboxTests(createUnusualSut(suiteDatabaseNames.outbox))

    inboxTests(createUnusualSut(suiteDatabaseNames.inbox))

    workflowKeyTests(store => createUnusualSut(`bus_session_${store}`))
  })
})
