import {
  DefaultHandlerRegistry,
  DefaultMessageSerializer,
  JsonSerializer,
  Logger,
  LoggerFactory,
  OutgoingMessage,
  ParkedOutgoingMessage,
  WorkflowStatus
} from '@node-ts/bus-core'
import {
  inboxTests,
  outboxTests,
  scheduledMessageRoundTripTests,
  workflowKeyTests,
  workflowStateRoundTripTests
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import {
  ClientBase,
  escapeIdentifier,
  Pool,
  PoolConfig,
  QueryConfig,
  types
} from 'pg'
import { Mock } from 'typemoq'
import { messageTypes, TestCommand, TestWorkflowState } from '../test'
import { PostgresPersistence } from './postgres-persistence'
import { postgresTransaction } from './postgres-transaction'
import { PostgresTransport } from './postgres-transport'
import { recordLogs } from './test/record-logs'

jest.setTimeout(30_000)

const RECEIVE_TIMEOUT_MS = 5_000

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const schemaName = 'session_tests'
const queueName = 'session-tests'
const suiteSchemaNames = {
  roundTrip: 'session_round_trip_tests',
  scheduled: 'session_scheduled_tests',
  outbox: 'session_outbox_tests',
  inbox: 'session_inbox_tests',
  endedEarly: 'session_ended_early',
  ignoredParsers: 'session_ignored_parsers',
  // Named after the stores of workflowKeyTests
  keys: 'session_keys',
  keysOutbox: 'session_keys_outbox'
}

const workflows = [
  { workflowStateType: TestWorkflowState, lookupFields: ['property1'] }
]
const subscriptions = {
  handledMessageNames: [TestCommand.NAME],
  topicIdentifiers: [],
  sendOnly: false,
  messageNames: [TestCommand.NAME],
  sendsAnyMessage: false
}
const initialization = {
  ...subscriptions,
  isHandled: () => true,
  autoProvision: false,
  verifyResources: true
}

/**
 * Creates a pool of the application's, whose sessions have settings of its own
 */
const createPool = (
  sessionSettings: string[],
  options: PoolConfig = {}
): Pool => {
  const pool = new Pool({
    connectionString,
    ...options,
    // The pool waits for it, although its types don't say so
    onConnect: (async (client: ClientBase) => {
      for (const setting of sessionSettings) {
        await client.query(setting)
      }
    }) as unknown as PoolConfig['onConnect']
  })
  pool.on('error', () => undefined)
  return pool
}

const createPersistence = (
  schema: string,
  pool?: Pool,
  loggerFactory: LoggerFactory = () => Mock.ofType<Logger>().object
): PostgresPersistence => {
  const sut = new PostgresPersistence(
    { connection: { connectionString }, schemaName: schema },
    pool
  )
  sut.prepare({ loggerFactory })
  return sut
}

const createTransport = (
  pool?: Pool,
  loggerFactory: LoggerFactory = () => Mock.ofType<Logger>().object
): PostgresTransport => {
  const sut = new PostgresTransport(
    { connection: { connectionString }, schemaName, queueName, listen: false },
    pool
  )
  sut.prepare({
    loggerFactory,
    messageSerializer: new DefaultMessageSerializer(
      new JsonSerializer(),
      new DefaultHandlerRegistry(),
      messageTypes
    )
  })
  return sut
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

const countRunning = async (
  persistence: PostgresPersistence,
  property1: string
): Promise<number> =>
  (
    await persistence.getWorkflowState({
      workflowStateType: TestWorkflowState,
      field: 'property1',
      value: property1,
      includeCompleted: false
    })
  ).length

/**
 * Receives one message
 * @returns undefined if none arrives
 */
const receive = async (transport: PostgresTransport) => {
  await transport.start()
  const timeout = setTimeout(() => void transport.stop(), RECEIVE_TIMEOUT_MS)
  const message = await transport.readNextMessage()
  clearTimeout(timeout)
  await transport.stop()
  if (message) {
    await transport.deleteMessage(message)
  }
  return message
}

describe('Postgres session settings', () => {
  let postgres: Pool

  const dropSchemas = async () => {
    for (const name of [schemaName, ...Object.values(suiteSchemaNames)]) {
      await postgres.query(
        `drop schema if exists ${escapeIdentifier(name)} cascade`
      )
    }
  }

  beforeAll(async () => {
    postgres = new Pool({ connectionString })
    await dropSchemas()
    const persistence = createPersistence(schemaName)
    await persistence.provision({ workflows, dryRun: false })
    await persistence.dispose()
    const transport = createTransport()
    await transport.provision({ ...subscriptions, dryRun: false })
    await transport.dispose()
  })

  afterAll(async () => {
    await dropSchemas()
    await postgres.end()
  })

  describe.each<[string, string[]]>([
    ['a transaction', ['begin']],
    [
      'a transaction with an old snapshot',
      ['begin isolation level repeatable read', 'select 1']
    ],
    ['a transaction that failed', ['begin', 'select 1 / 0']]
  ])('when the application leaves %s open on a connection', (_, statements) => {
    const property1 = randomUUID()
    const message = createMessage()
    const { loggerFactory, holding } = recordLogs()
    let pool: Pool
    let sut: PostgresPersistence
    let transport: PostgresTransport
    let other: PostgresPersistence
    let found: number[]
    let foundByOther: number
    let stored: number | null
    let received: unknown

    beforeAll(async () => {
      // Without anything else running, it always hands out the connection that was last released
      pool = createPool([], { max: 2 })
      sut = createPersistence(schemaName, pool, loggerFactory)
      transport = createTransport(pool)
      other = createPersistence(schemaName)
      const leaveOpen = async () => {
        const client = await pool.connect()
        for (const statement of statements) {
          await client.query(statement).catch(() => undefined)
        }
        client.release()
      }

      await leaveOpen()
      found = [await countRunning(sut, property1)]
      await leaveOpen()
      await other.saveWorkflowState(createState(property1))
      found.push(await countRunning(sut, property1))
      await leaveOpen()
      await sut.saveWorkflowState(createState(property1))
      foundByOther = await countRunning(other, property1)

      await leaveOpen()
      const transaction = await sut.beginTransaction()
      await transaction.storeOutgoingMessages([message])
      await transaction.commit()
      stored = (
        await postgres.query(
          `select 1 from "${schemaName}".outgoing_messages where id = $1`,
          [message.id]
        )
      ).rowCount

      await leaveOpen()
      await transport.send(new TestCommand(property1))
      const receiver = createTransport()
      received = (await receive(receiver))?.domainMessage
      await receiver.dispose()
    })

    afterAll(async () => {
      await sut.dispose()
      await other.dispose()
    })

    it('should find what was saved since it last looked', () => {
      expect(found).toEqual([0, 1])
    })

    it('should save workflow state', () => {
      expect(foundByOther).toEqual(2)
    })

    it('should commit what it stores', () => {
      expect(stored).toEqual(1)
    })

    it('should send messages', () => {
      expect(received).toMatchObject({ property1 })
    })

    it('should warn each time, since what was open is lost', () => {
      expect(holding('left a transaction open')).toHaveLength(4)
    })
  })

  describe.each<[string, () => { application: Pool; shared: Pool }]>([
    [
      'has one connection',
      () => {
        const pool = createPool([], { max: 1 })
        return { application: pool, shared: pool }
      }
    ],
    [
      "doesn't say how many connections it has",
      () => {
        const application = createPool([])
        const shared = {
          connect: application.connect.bind(application),
          end: application.end.bind(application)
        } as unknown as Pool
        return { application, shared }
      }
    ]
  ])(
    'when the application runs a transaction with a pool that %s',
    (_, createPools) => {
      const writesTable = `"${schemaName}".writes`
      const { loggerFactory, holding } = recordLogs()
      let sut: PostgresPersistence
      let kept: Record<'commit' | 'rollback', number[]>

      beforeAll(async () => {
        await postgres.query(
          `create table if not exists ${writesTable} (value text)`
        )
        const { application, shared } = createPools()
        sut = createPersistence(schemaName, shared, loggerFactory)
        const other = createPersistence(schemaName)
        const runTransaction = async (end: string): Promise<number[]> => {
          const value = randomUUID()
          await application.query('begin')
          await application.query(`insert into ${writesTable} values ($1)`, [
            value
          ])
          await sut.saveWorkflowState(createState(value))
          const foundInside = await countRunning(sut, value)
          await application.query(end)
          const { rows } = await postgres.query(
            `select 1 from ${writesTable} where value = $1`,
            [value]
          )
          return [foundInside, rows.length, await countRunning(other, value)]
        }
        kept = {
          commit: await runTransaction('commit'),
          // As a test does to undo what it wrote
          rollback: await runTransaction('rollback')
        }
        await other.dispose()
      })

      afterAll(async () => sut.dispose())

      it('should keep what both wrote if it is committed', () => {
        expect(kept.commit).toEqual([1, 1, 1])
      })

      it('should keep nothing if it is rolled back', () => {
        expect(kept.rollback).toEqual([1, 0, 0])
      })

      it('should warn once', () => {
        expect(holding('left a transaction open')).toHaveLength(1)
      })
    }
  )

  describe.each([
    ['verifies its resources', true],
    ["doesn't, such as when it has just provisioned them", false]
  ])(
    'when the text of its connections is stored as other text, and the bus %s',
    (_, verifyResources) => {
      const { loggerFactory, holding } = recordLogs()
      let numLogged: number

      beforeAll(async () => {
        const createLatin1Pool = () =>
          createPool(["set client_encoding = 'LATIN1'"])
        const persistence = createPersistence(
          schemaName,
          createLatin1Pool(),
          loggerFactory
        )
        await persistence.initialize({ workflows, verifyResources })
        const pool = createLatin1Pool()
        const transport = createTransport(pool, loggerFactory)
        await transport.initialize({ ...initialization, verifyResources })
        // Each waits for the statements that are still running
        await persistence.dispose()
        await transport.dispose()
        await pool.end()
        numLogged = holding('client_encoding').length
      })

      it.each(['PostgresPersistence', 'PostgresTransport'])(
        'should start %s, and log an error that names the setting',
        adapterName => {
          const logs = holding(`connections of ${adapterName}`)
          expect(logs).toHaveLength(1)
          expect(logs[0]).toMatch(/^error .*client_encoding.*LATIN1/)
        }
      )

      it('should log it once for each', () => {
        expect(numLogged).toEqual(2)
      })

      it('should say that removing the setting is not enough', () => {
        expect(holding("Don't only remove")).toHaveLength(2)
      })
    }
  )

  describe("when the database can't be reached, and the bus doesn't verify its resources", () => {
    const { loggerFactory, holding } = recordLogs()

    beforeAll(async () => {
      const pool = new Pool({ host: '127.0.0.1', port: 1 })
      const persistence = createPersistence(schemaName, pool, loggerFactory)
      await persistence.initialize({ workflows, verifyResources: false })
      const transport = createTransport(pool, loggerFactory)
      await transport.initialize({ ...initialization, verifyResources: false })
      await persistence.dispose()
      await transport.dispose()
    })

    it('should start without a warning', () => {
      expect([...holding('warn '), ...holding('error ')]).toEqual([])
    })
  })

  describe("when its pool ignores a statement's own type parsers, as with pg-native", () => {
    const message = createMessage()
    const parked = createMessage()
    let claimed: OutgoingMessage[]
    let listed: ParkedOutgoingMessage[]

    beforeAll(async () => {
      const pool = createPool([])
      pool.on('connect', client => {
        const query = client.query.bind(client) as (
          ...args: unknown[]
        ) => unknown
        Object.assign(client, {
          query: (statement: string | QueryConfig, ...args: unknown[]) =>
            typeof statement === 'string'
              ? query(statement, ...args)
              : query({ text: statement.text, values: statement.values })
        })
      })
      const sut = createPersistence(suiteSchemaNames.ignoredParsers, pool)
      await sut.provision({ workflows: [], dryRun: false, parking: true })
      const claim = async () =>
        sut.claimDueOutgoingMessages({
          limit: 10,
          leaseMs: 1_000,
          maxLeaseMs: 1_000,
          replies: false
        })
      await sut.storeOutgoingMessages([parked])
      const [{ id, attempts }] = await claim()
      await sut.recordRefusedOutgoingMessages(
        [{ id, attempts: attempts!, error: { name: 'Refused', message: '' } }],
        1
      )
      listed = await sut.listParkedOutgoingMessages({ limit: 10 })
      await sut.storeOutgoingMessages([message])
      claimed = await claim()
      await sut.dispose()
    })

    it('should still read when a message is due', () => {
      expect(claimed).toMatchObject([{ id: message.id, dueAt: message.dueAt }])
    })

    it('should still read when a parked message was due', () => {
      expect(listed).toMatchObject([{ id: parked.id, dueAt: parked.dueAt }])
    })
  })

  describe.each<[string, string[], PoolConfig]>([
    ['the client_encoding option of pg', [], { client_encoding: 'LATIN1' }],
    ['another name of UTF8', ["set client_encoding = 'unicode'"], {}],
    // Postgres then stores the bytes it gets
    ['no encoding', ["set client_encoding = 'SQL_ASCII'"], {}]
  ])('when its connections have %s', (_, sessionSettings, options) => {
    const property1 = `é€😀${randomUUID()}`
    let error: unknown
    let foundByOther: number

    beforeAll(async () => {
      const sut = createPersistence(
        schemaName,
        createPool(sessionSettings, options)
      )
      error = await sut
        .initialize({ workflows, verifyResources: true })
        .catch((e: unknown) => e)
      await sut.saveWorkflowState(createState(property1))
      await sut.dispose()
      const other = createPersistence(schemaName)
      foundByOther = await countRunning(other, property1)
      await other.dispose()
    })

    it('should start', () => {
      expect(error).toBeUndefined()
    })

    it('should store text as it is', () => {
      expect(foundByOther).toEqual(1)
    })
  })

  describe('when a server becomes read-only', () => {
    let connections = 0
    let errors: unknown[]
    let isStored: boolean

    beforeAll(async () => {
      const pool = createPool([], { max: 1 })
      // As when a proxy leads to a server that was the primary before a failover, and then to the new one
      pool.on('connect', client => {
        connections++
        if (connections <= 2) {
          void client.query('set default_transaction_read_only = on')
        }
      })
      const sut = createPersistence(schemaName, pool)
      errors = []
      const handle = async (work: 'inbox' | 'handler'): Promise<void> => {
        const transaction = await sut.beginTransaction()
        try {
          if (work === 'inbox') {
            await transaction.recordIncomingMessage!('endpoint', randomUUID())
          } else {
            await postgresTransaction({ transaction }).query(
              `delete from "${schemaName}".inbox`
            )
          }
          await transaction.commit()
        } catch (error) {
          errors.push(error)
          await transaction.rollback()
        }
      }
      await handle('inbox')
      await handle('handler')
      await handle('inbox')
      isStored = errors.length === 2
      await sut.dispose()
    })

    it('should fail with the error of Postgres', () => {
      expect(errors).toMatchObject([{ code: '25006' }, { code: '25006' }])
    })

    it('should connect again after each failure, so it finds the new primary', () => {
      expect(connections).toEqual(3)
      expect(isStored).toEqual(true)
    })
  })

  describe('when many settings of its pool are unusual', () => {
    /**
     * Parsers that applications set, such as to read dates with a library of their own
     */
    const asText = new Set<number>([
      types.builtins.BOOL,
      types.builtins.INT4,
      types.builtins.INT8,
      types.builtins.JSON,
      types.builtins.JSONB,
      types.builtins.TIMESTAMPTZ
    ])
    const createUnusualPool = () =>
      createPool(
        [
          "set datestyle = 'German'",
          'set standard_conforming_strings = off',
          "set search_path = ''",
          "set timezone = 'Asia/Kolkata'"
        ],
        {
          types: {
            getTypeParser: ((oid: number, format?: 'text') =>
              asText.has(oid)
                ? (text: string) => text
                : types.getTypeParser(
                    oid,
                    format
                  )) as typeof types.getTypeParser
          }
        }
      )
    const createUnusualSut = (schema: string) =>
      createPersistence(schema, createUnusualPool())

    workflowStateRoundTripTests(createUnusualSut(suiteSchemaNames.roundTrip))

    scheduledMessageRoundTripTests(createUnusualSut(suiteSchemaNames.scheduled))

    outboxTests(createUnusualSut(suiteSchemaNames.outbox))

    inboxTests(createUnusualSut(suiteSchemaNames.inbox))

    workflowKeyTests(store => createUnusualSut(`session_${store}`))

    describe('and a handler commits early, then fails', () => {
      const messageId = randomUUID()
      let isRecordedAgain: boolean

      beforeAll(async () => {
        const sut = createUnusualSut(suiteSchemaNames.endedEarly)
        await sut.provision({ workflows: [], dryRun: false })
        const transaction = await sut.beginTransaction()
        await transaction.recordIncomingMessage!('endpoint', messageId)
        // Not refused, as the bus doesn't read on after the body of a function
        await postgresTransaction({ transaction })
          .query(
            'create or replace function pg_temp.one() returns int begin atomic select 1; end; commit'
          )
          .catch(() => undefined)
        await transaction.rollback()
        const retry = await sut.beginTransaction()
        isRecordedAgain = await retry.recordIncomingMessage!(
          'endpoint',
          messageId
        )
        await retry.rollback()
        await sut.dispose()
      })

      it('should not keep that the message was handled', () => {
        expect(isRecordedAgain).toEqual(true)
      })
    })

    describe('and a transport uses it', () => {
      let received: Awaited<ReturnType<typeof receive>>

      beforeAll(async () => {
        const pool = createUnusualPool()
        const sut = createTransport(pool)
        await sut.initialize(initialization)
        await sut.send(new TestCommand('value'), {
          messageId: 'message-id',
          attributes: { attribute: 1 },
          stickyAttributes: { sticky: true }
        })
        received = await receive(sut)
        await sut.dispose()
        await pool.end()
      })

      it('should receive messages with their attributes', () => {
        expect(received).toMatchObject({
          domainMessage: { property1: 'value' },
          attributes: {
            messageId: 'message-id',
            attributes: { attribute: 1 },
            stickyAttributes: { sticky: true }
          },
          failedAttempts: 0,
          abandonedDeliveries: 0
        })
      })
    })
  })
})
