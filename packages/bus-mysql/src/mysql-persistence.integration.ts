import {
  Bus,
  BusInstance,
  Logger,
  MessageNotSendable,
  OutgoingMessage,
  PersistedWorkflow,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  WorkflowStateVersionConflict,
  WorkflowStatus
} from '@node-ts/bus-core'
import {
  inboxTests,
  outboxTests,
  scheduledMessageRoundTripTests,
  workflowStateRoundTripTests
} from '@node-ts/bus-test'
import { Pool, PoolOptions } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { Mock } from 'typemoq'
import {
  messageTypes,
  TestCommand,
  TestWorkflow,
  TestWorkflowState
} from '../test'
import {
  InvalidDatabaseName,
  TableLocked,
  WorkflowStateTooLarge
} from './error'
import { MysqlPersistence } from './mysql-persistence'
import { createTestPool, mysqlUrl, queryRows } from './test/mysql-url'

jest.setTimeout(30_000)

const databaseName = 'bus_persistence_tests'
const suiteDatabaseNames = {
  roundTrip: 'bus_round_trip_tests',
  scheduled: 'bus_scheduled_tests',
  outbox: 'bus_outbox_tests',
  inbox: 'bus_inbox_tests'
}

const loggerFactory = () => Mock.ofType<Logger>().object

const createSut = (database: string, connection: PoolOptions = {}) => {
  const sut = new MysqlPersistence({
    connection: { uri: mysqlUrl, ...connection },
    databaseName: database
  })
  sut.prepare({ loggerFactory })
  return sut
}

/**
 * The test workflow state, looked up by the given fields
 */
const testWorkflow = (...lookupFields: string[]): PersistedWorkflow => ({
  workflowStateType: TestWorkflowState,
  lookupFields
})

const createState = (values: object = {}): TestWorkflowState =>
  Object.assign(new TestWorkflowState(), {
    $workflowId: randomUUID(),
    $status: WorkflowStatus.Running,
    $version: 0,
    ...values
  })

const createMessage = (message: object = {}): OutgoingMessage => {
  const id = randomUUID()
  return {
    id,
    kind: 'send',
    message: { $name: TestCommand.NAME, $version: 0, ...message },
    attributes: { messageId: id, attributes: {}, stickyAttributes: {} },
    headers: {},
    dueAt: new Date(Date.now() - 1_000)
  }
}

describe('MysqlPersistence', () => {
  let mysql: Pool

  const dropDatabase = async (name: string) =>
    mysql.query(`drop database if exists \`${name}\``)

  /**
   * Has a persistence with a database of its own, which is dropped before and after, for the tests of a block
   */
  const withDatabase = (
    name: string,
    connection?: PoolOptions
  ): (() => MysqlPersistence) => {
    let sut: MysqlPersistence
    beforeAll(async () => {
      await dropDatabase(name)
      sut = createSut(name, connection)
    })
    afterAll(async () => {
      await sut.dispose()
      await dropDatabase(name)
    })
    return () => sut
  }

  beforeAll(async () => {
    mysql = createTestPool()
    for (const name of [databaseName, ...Object.values(suiteDatabaseNames)]) {
      await dropDatabase(name)
    }
  })

  afterAll(async () => {
    for (const name of [databaseName, ...Object.values(suiteDatabaseNames)]) {
      await dropDatabase(name)
    }
    await mysql.end()
  })

  describe('when a bus provisions at startup', () => {
    let sut: MysqlPersistence
    let bus: BusInstance

    const findByProperty1 = async (value: string, includeCompleted = false) =>
      sut.getWorkflowState({
        workflowStateType: TestWorkflowState,
        field: 'property1',
        value,
        includeCompleted
      })

    beforeAll(async () => {
      sut = createSut(databaseName)
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withLogger(loggerFactory)
        .withPersistence(sut)
        .withWorkflow(TestWorkflow)
        .withAutoProvision()
        .build()
      await bus.initialize()
      await bus.start()
    })

    afterAll(async () => bus.dispose())

    it('should create its tables', async () => {
      const tables = await queryRows<{ name: string }>(
        mysql,
        'select table_name as name from information_schema.tables where table_schema = ? order by 1',
        [databaseName]
      )
      expect(tables.map(({ name }) => name)).toEqual([
        'bus_inbox',
        'bus_outgoing_messages',
        'bus_workflow_testworkflowstate'
      ])
    })

    describe('and new workflow state is saved', () => {
      const state = createState({ property1: 'something', eventValue: 'abc' })
      let found: TestWorkflowState[]

      beforeAll(async () => {
        await sut.saveWorkflowState(state)
        found = await findByProperty1('something')
      })

      it('should find it by a field, with the next version', () => {
        expect(found).toEqual([{ ...state, $version: 1 }])
      })

      it('should not change the object it was given', () => {
        expect(state.$version).toEqual(0)
      })

      describe('and then updated', () => {
        let staleError: unknown
        let updated: TestWorkflowState[]

        beforeAll(async () => {
          await sut.saveWorkflowState({ ...found[0], eventValue: 'else' })
          staleError = await sut
            .saveWorkflowState({ ...found[0], eventValue: 'stale' })
            .catch((e: unknown) => e)
          updated = await findByProperty1('something')
        })

        it('should find the update, with the next version', () => {
          expect(updated).toEqual([
            { ...state, eventValue: 'else', $version: 2 }
          ])
        })

        it('should refuse to save a version that is no longer the latest', () => {
          expect(staleError).toBeInstanceOf(WorkflowStateVersionConflict)
        })
      })
    })

    describe('and the state of a workflow that is complete is saved', () => {
      const property1 = randomUUID()

      beforeAll(async () =>
        sut.saveWorkflowState(
          createState({ $status: WorkflowStatus.Complete, property1 })
        )
      )

      it('should only find it when completed ones are included', async () => {
        expect(await findByProperty1(property1)).toEqual([])
        expect(await findByProperty1(property1, true)).toHaveLength(1)
      })
    })

    describe('and values differ in what MySQL often ignores', () => {
      const values = ['Order', 'order', 'order ', ' order', 'ordér', 'order\0']

      beforeAll(async () => {
        for (const property1 of values) {
          await sut.saveWorkflowState(createState({ property1 }))
        }
      })

      it.each(values)(
        'should only find the exact value for %j',
        async value => {
          const found = await findByProperty1(value)
          expect(found.map(({ property1 }) => property1)).toEqual([value])
        }
      )
    })

    describe.each<[string, object]>([
      [
        'is nested deeper than JSON functions allow',
        {
          eventValue: Array.from({ length: 500 }).reduce<object>(
            nested => ({ nested }),
            {}
          )
        }
      ],
      ['has half a surrogate pair', { eventValue: 'cut \ud83d' }],
      ['has a NUL character', { eventValue: 'a\0b' }],
      ['has a long value that it is looked up by', {}]
    ])('and the state %s', (_, values) => {
      const state = createState({
        property1: `${randomUUID()}${'é'.repeat(10_000)}`,
        ...values
      })

      beforeAll(async () => sut.saveWorkflowState(state))

      it('should find it as it was saved', async () => {
        expect(await findByProperty1(state.property1)).toEqual([
          { ...state, $version: 1 }
        ])
      })
    })

    describe('and messages have ids that differ in what MySQL often ignores', () => {
      const ids = ['Id', 'id', 'id ', 'i'.repeat(5_000), 'i'.repeat(5_001)]
      let duplicateIds: string[]
      let recorded: boolean[]

      beforeAll(async () => {
        const messages = ids.map(id => ({
          ...createMessage(),
          id,
          dueAt: new Date('2900-01-01T00:00:00.000Z')
        }))
        duplicateIds = [
          ...(await sut.storeOutgoingMessages(messages)),
          ...(await sut.storeOutgoingMessages([...messages, createMessage()]))
        ]
        await sut.deleteOutgoingMessages(ids)
        const transaction = await sut.beginTransaction()
        recorded = []
        for (const id of [...ids, 'id']) {
          recorded.push(await transaction.recordIncomingMessage('orders', id))
        }
        await transaction.rollback()
      })

      it('should store each, and report those that are stored already', () => {
        expect(duplicateIds).toEqual(ids)
      })

      it('should record each in the inbox once', () => {
        expect(recorded).toEqual([...ids.map(() => true), false])
      })
    })

    describe.each<[string, Partial<OutgoingMessage>]>([
      ['id', { id: 'order-\ud83d' }],
      ['return address', { kind: 'reply', destination: 'orders-\ud83d' }]
    ])('and the %s of a message has half a surrogate pair', (field, values) => {
      it('should refuse to store it, without quoting it', async () => {
        const error = await sut
          .storeOutgoingMessages([{ ...createMessage(), ...values }])
          .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(MessageNotSendable)
        expect((error as Error).message).toContain(`its ${field} has half`)
        expect((error as Error).message).not.toContain('order')
      })
    })

    describe('and a message is due after the last year that MySQL has', () => {
      it('should refuse to store it', async () => {
        await expect(
          sut.storeOutgoingMessages([
            { ...createMessage(), dueAt: new Date(8.64e15) }
          ])
        ).rejects.toMatchObject({
          constructor: MessageNotSendable,
          message: expect.stringContaining('after the year 9999')
        })
      })
    })
  })

  describe('when many messages are stored at once', () => {
    const sut = withDatabase('bus_many_messages_tests')
    const messages = Array.from({ length: 45 }, createMessage)
    let claimedIds: string[]

    beforeAll(async () => {
      await sut().provision({ workflows: [], dryRun: false })
      await sut().storeOutgoingMessages(messages)
      const claimed = await sut().claimDueOutgoingMessages({
        replies: false,
        limit: 100,
        leaseMs: 1_000,
        maxLeaseMs: 1_000
      })
      claimedIds = claimed.map(({ id }) => id)
    })

    it('should store each', () => {
      expect(claimedIds.sort()).toEqual(messages.map(({ id }) => id).sort())
    })
  })

  describe('when something is larger than max_allowed_packet', () => {
    const MEGABYTE = 1024 * 1024
    const sut = withDatabase('bus_max_packet_tests')
    let previous: number
    let errors: unknown[]
    let isStillOpen: boolean

    beforeAll(async () => {
      ;[{ previous }] = await queryRows<{ previous: number }>(
        mysql,
        'select @@global.max_allowed_packet as previous'
      )
      // Read by connections that are made after it's set, and other tests don't run at the same time
      await mysql.query(`set global max_allowed_packet = ${2 * MEGABYTE}`)
      await sut().provision({
        workflows: [testWorkflow('property1')],
        dryRun: false
      })
      const large = 'x'.repeat(2 * MEGABYTE)
      const transaction = await sut().beginTransaction()
      errors = [
        await transaction
          .storeOutgoingMessages([createMessage(), createMessage({ large })])
          .catch((e: unknown) => e),
        await transaction
          .saveWorkflowState(createState({ property1: large }))
          .catch((e: unknown) => e)
      ]
      // Under the limit, but more than fits in one statement together
      const messages = Array.from({ length: 4 }, () =>
        createMessage({ large: 'x'.repeat(MEGABYTE) })
      )
      isStillOpen =
        (await transaction.storeOutgoingMessages(messages)).length === 0
      await transaction.commit()
    })

    afterAll(async () =>
      mysql.query(`set global max_allowed_packet = ${previous}`)
    )

    it('should refuse it, naming it and the limit, and keep the connection', () => {
      expect(errors).toEqual([
        expect.any(MessageNotSendable),
        expect.any(WorkflowStateTooLarge)
      ])
      for (const error of errors as Error[]) {
        expect(error.message).toContain(`max_allowed_packet of ${2 * MEGABYTE}`)
      }
      expect(isStillOpen).toEqual(true)
    })
  })

  describe.each<[string, PoolOptions['typeCast']]>([
    ['no types', false],
    [
      'long text as bytes',
      (field, next) => (field.type === 'BLOB' ? field.buffer() : next())
    ],
    ['nonsense', () => 'nonsense']
  ])(
    'when the session and the driver have unusual settings, and it reads %s',
    (_, typeCast) => {
      const sut = withDatabase('bus_settings_tests', {
        timezone: '+09:00',
        dateStrings: true,
        rowsAsArray: true,
        namedPlaceholders: true,
        jsonStrings: true,
        typeCast,
        flags: ['-FOUND_ROWS']
      })
      const message = createMessage()
      const claim = async () =>
        sut().claimDueOutgoingMessages({
          replies: false,
          limit: 1,
          leaseMs: 0,
          maxLeaseMs: 0
        })
      let claimed: OutgoingMessage[]
      let claimedAfterDelete: OutgoingMessage[]
      let found: TestWorkflowState[]
      let conflict: unknown

      beforeAll(async () => {
        await mysql.query("set global time_zone = '-11:00'")
        await sut().provision({
          workflows: [testWorkflow('property1')],
          dryRun: false
        })
        await sut().initialize({
          workflows: [testWorkflow('property1')],
          verifyResources: true
        })
        await sut().storeOutgoingMessages([message])
        claimed = await claim()
        await sut().deleteOutgoingMessages(claimed.map(({ id }) => id))
        claimedAfterDelete = await claim()
        const state = createState({ property1: `it's \\ "quoted"` })
        await sut().saveWorkflowState(state)
        found = await sut().getWorkflowState({
          workflowStateType: TestWorkflowState,
          field: 'property1',
          value: state.property1,
          includeCompleted: false
        })
        conflict = await sut()
          .saveWorkflowState({ ...state, $version: 5 })
          .catch((e: unknown) => e)
      })

      afterAll(async () => mysql.query("set global time_zone = 'SYSTEM'"))

      it('should claim messages by their due time, and return it unchanged', () => {
        expect(claimed).toEqual([{ ...message, attempts: 1 }])
      })

      it('should not claim it again once it is deleted', () => {
        expect(claimedAfterDelete).toEqual([])
      })

      it('should find and check state', () => {
        expect(found).toHaveLength(1)
        expect(conflict).toBeInstanceOf(WorkflowStateVersionConflict)
      })
    }
  )

  describe('when it is provisioned', () => {
    const name = "bus-Provision's `tests`"
    const fields = ['property1', 'Property1', `it's "$.quoted" \\ \``, '订单']
    const workflow = testWorkflow(...fields)
    const state = createState(
      Object.fromEntries(fields.map((field, index) => [field, index]))
    )
    let plan: ProvisioningPlan
    let databasesAfterDryRun: unknown[]
    let missing: string[][]
    let found: number[]

    const missingFor = async (...workflows: PersistedWorkflow[]) => {
      const sut = createSut(name)
      const error = await sut
        .initialize({ workflows, verifyResources: true })
        .catch((e: unknown) => e)
      await sut.dispose()
      return error instanceof ResourcesNotProvisioned
        ? error.missingResources
        : [String(error)]
    }

    beforeAll(async () => {
      await mysql.query(`drop database if exists ${mysql.escapeId(name)}`)
      const processes = Array.from({ length: 5 }, () => createSut(name))
      plan = await processes[0].provision({
        workflows: [workflow],
        dryRun: true
      })
      databasesAfterDryRun = await queryRows(
        mysql,
        'select 1 from information_schema.schemata where schema_name = ?',
        [name]
      )
      missing = [await missingFor(workflow)]
      const provisionAll = async (...workflows: PersistedWorkflow[]) =>
        Promise.all(
          processes.map(async sut =>
            sut.provision({ workflows, dryRun: false })
          )
        )
      await provisionAll()
      missing.push(await missingFor(workflow))
      await provisionAll(testWorkflow('property1'))
      await processes[0].saveWorkflowState(state)
      missing.push(await missingFor(workflow))
      // Now with fields that the version before didn't look instances up by
      await provisionAll(workflow)
      await provisionAll(workflow)
      missing.push(await missingFor(workflow))
      found = []
      for (const [index, field] of fields.entries()) {
        const states = await processes[index].getWorkflowState({
          workflowStateType: TestWorkflowState,
          field: field as 'property1',
          value: index,
          includeCompleted: false
        })
        found.push(states.length)
      }
      await Promise.all(processes.map(async sut => sut.dispose()))
    })

    afterAll(async () =>
      mysql.query(`drop database if exists ${mysql.escapeId(name)}`)
    )

    it('should plan the database, tables, indexes and grants', () => {
      expect(plan.adapter).toEqual('MysqlPersistence')
      expect(plan.resources.map(({ type }) => type)).toEqual([
        'mysql-database',
        'mysql-table',
        'mysql-index',
        'mysql-table',
        'mysql-index',
        'mysql-table',
        ...fields.map(() => 'mysql-index')
      ])
      expect(plan.runtimePermissions?.document).toHaveLength(3)
    })

    it('should create nothing in a dry run', () => {
      expect(databasesAfterDryRun).toEqual([])
    })

    it('should name what is missing at startup, and nothing once it is there', () => {
      const [withoutDatabase, withoutTable, withoutIndexes, complete] = missing
      const database = mysql.escapeId(name)
      expect(withoutDatabase).toEqual([`MySQL database ${database}`])
      expect(withoutTable).toEqual([
        `MySQL table ${database}.\`bus_workflow_testworkflowstate\``
      ])
      expect(withoutIndexes).toHaveLength(3)
      expect(withoutIndexes[0]).toMatch(
        /^MySQL index `lookup_Property1_[0-9a-f]{12}` of .*`bus_workflow_testworkflowstate`$/
      )
      expect(complete).toEqual(['undefined'])
    })

    it('should find what was saved before a field was indexed', () => {
      expect(found).toEqual(fields.map(() => 1))
    })
  })

  describe('when creating a table deadlocks with another process that creates it', () => {
    const name = 'bus_provision_deadlock_tests'

    /**
     * Provisions on a pool where the first attempts to create a table deadlock, which the server rarely does
     * @returns what it failed with, and how often it tried to create the first table
     */
    const provisionWith = async (deadlocks: number) => {
      const pool = createTestPool()
      const getConnection = pool.getConnection.bind(pool)
      let tries = 0
      pool.getConnection = async () => {
        const connection = await getConnection()
        const query = connection.query.bind(connection) as (
          ...args: unknown[]
        ) => Promise<never>
        connection.query = async (...args: unknown[]) => {
          const [{ sql }] = args as [{ sql: string }]
          if (sql.includes('create table') && sql.includes('`bus_inbox`')) {
            tries++
            if (tries <= deadlocks) {
              throw Object.assign(new Error('Deadlock found'), { errno: 1213 })
            }
          }
          return query(...args)
        }
        return connection
      }
      const sut = new MysqlPersistence(
        { connection: {}, databaseName: name },
        pool
      )
      sut.prepare({ loggerFactory })
      const error = await sut.provision({ workflows: [], dryRun: false }).then(
        () => undefined,
        (e: unknown) => e
      )
      await sut.dispose()
      return { error, tries }
    }

    beforeEach(async () => dropDatabase(name))
    afterAll(async () => dropDatabase(name))

    it('should try again', async () => {
      const { error, tries } = await provisionWith(3)
      expect(error).toBeUndefined()
      expect(tries).toEqual(4)
      const tables = await queryRows(
        mysql,
        'select 1 from information_schema.tables where table_schema = ?',
        [name]
      )
      expect(tables).toHaveLength(2)
    })

    it('should give up in the end, with the error of the server', async () => {
      const { error, tries } = await provisionWith(Infinity)
      expect(error).toMatchObject({ errno: 1213 })
      expect(tries).toEqual(10)
    })
  })

  describe('when a table lacks an index that is not of a lookup', () => {
    const name = 'bus_missing_index_tests'
    const sut = withDatabase(name)
    let missing: unknown
    let afterProvisioning: unknown

    beforeAll(async () => {
      const provisioning = { workflows: [], dryRun: false }
      const initializing = { workflows: [], verifyResources: true }
      await sut().provision(provisioning)
      await mysql.query(
        `alter table ${name}.bus_outgoing_messages drop index available_at`
      )
      await mysql.query(`alter table ${name}.bus_inbox drop index processed_at`)
      missing = await sut()
        .initialize(initializing)
        .catch((e: unknown) => e)
      await sut().provision(provisioning)
      afterProvisioning = await sut()
        .initialize(initializing)
        .catch((e: unknown) => e)
    })

    it('should name them at startup', () => {
      expect(missing).toMatchObject({
        missingResources: [
          expect.stringContaining('`available_at`'),
          expect.stringContaining('`processed_at`')
        ]
      })
    })

    it('should create them when it is provisioned', () => {
      expect(afterProvisioning).toBeUndefined()
    })
  })

  describe('when a transaction keeps the table of a workflow locked', () => {
    const sut = withDatabase('bus_locked_tests')
    let error: unknown

    beforeAll(async () => {
      await sut().provision({ workflows: [testWorkflow()], dryRun: false })
      const transaction = await sut().beginTransaction()
      await transaction.saveWorkflowState(createState())
      error = await sut()
        .provision({ workflows: [testWorkflow('property1')], dryRun: false })
        .catch((e: unknown) => e)
      await transaction.rollback()
    })

    it('should give up, naming the index, which has the field in it', () => {
      expect(error).toBeInstanceOf(TableLocked)
      expect(error).toMatchObject({
        index: expect.stringMatching(/^lookup_property1_/)
      })
    })
  })

  describe('when two workflow states share a table', () => {
    class FirstState extends TestWorkflowState {
      $name = '@acme/orders'
    }
    class SecondState extends TestWorkflowState {
      $name = 'ACME orders'
    }
    const sut = withDatabase('bus_shared_table_tests')
    let found: string[][]

    beforeAll(async () => {
      const states = [FirstState, SecondState]
      await sut().provision({
        workflows: states.map((workflowStateType, index) => ({
          workflowStateType,
          lookupFields:
            index === 0 ? ['property1'] : ['property1', '$workflowId']
        })),
        dryRun: false
      })
      for (const { $name } of states.map(State => new State())) {
        await sut().saveWorkflowState(createState({ $name, property1: 'x' }))
      }
      found = []
      for (const workflowStateType of states) {
        const rows = await sut().getWorkflowState({
          workflowStateType,
          field: 'property1',
          value: 'x',
          includeCompleted: false
        })
        found.push(rows.map(({ $name }) => $name))
      }
    })

    it('should only find those of the workflow', () => {
      expect(found).toEqual([['@acme/orders'], ['ACME orders']])
    })
  })

  describe('when its database is not a name MySQL can use', () => {
    it.each(['', 'a\0', 'orders ', 'x'.repeat(65)])(
      'should refuse %j',
      async name => {
        const sut = createSut(name)
        await expect(
          sut.initialize({ workflows: [], verifyResources: true })
        ).rejects.toBeInstanceOf(InvalidDatabaseName)
        await expect(
          sut.provision({ workflows: [], dryRun: true })
        ).rejects.toBeInstanceOf(InvalidDatabaseName)
        await sut.dispose()
      }
    )
  })

  describe('when messages are claimed from many of both kinds, some of them parked', () => {
    const name = 'bus_claim_tests'
    const sut = withDatabase(name)
    let locked: Record<string, number>
    let claimed: string[][]

    beforeAll(async () => {
      await sut().provision({ workflows: [], dryRun: false })
      const connection = await mysql.getConnection()
      await connection.query(`
        insert into ${name}.bus_outgoing_messages
          (id_hash, id, kind, is_reply, message_name, message, attributes, headers, due_at, available_at, attempts, parked_at)
        with recursive numbers as (select 1 as n union all select n + 1 from numbers where n < 900)
        select unhex(sha2(concat('["', kind, state, n, '"]'), 256)), concat(kind, state, n), kind, kind = 'reply',
          'test', '{}', '{}', '{}', '2020-01-01',
          if(state = 'due', '2020-01-01', '9999-12-31 23:59:59.999999'), 0, if(state = 'due', null, '2020-01-01')
        from numbers, (select 'send' as kind union all select 'reply') as kinds,
          (select 'due' as state union all select 'parked') as states`)
      await connection.query(`analyze table ${name}.bus_outgoing_messages`)
      connection.release()

      const claim = async (replies: boolean) =>
        (
          await sut().claimDueOutgoingMessages({
            replies,
            limit: 10,
            leaseMs: 60_000,
            maxLeaseMs: 60_000
          })
        ).map(({ kind }) => kind)
      // A claim that has locked its rows, but not updated them. If it locked more than its limit, the next finds none.
      const holder = await mysql.getConnection()
      await holder.query('set transaction isolation level read committed')
      await holder.query('start transaction')
      await holder.query(
        `select id from ${name}.bus_outgoing_messages force index (available_at)
          where is_reply = 0 and available_at <= utc_timestamp(6)
          order by available_at limit 880 for update skip locked`
      )
      claimed = [await claim(false), await claim(false), await claim(true)]
      locked = { sends: (await claim(false)).length }
      await holder.query('rollback')
      holder.release()
    })

    it('should claim from what others have not locked, of the kind asked for', () => {
      expect(claimed).toEqual([
        Array(10).fill('send'),
        Array(10).fill('send'),
        Array(10).fill('reply')
      ])
      expect(locked).toEqual({ sends: 0 })
    })
  })

  workflowStateRoundTripTests(createSut(suiteDatabaseNames.roundTrip))

  scheduledMessageRoundTripTests(createSut(suiteDatabaseNames.scheduled))

  outboxTests(createSut(suiteDatabaseNames.outbox))

  inboxTests(createSut(suiteDatabaseNames.inbox))
})
