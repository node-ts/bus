import {
  Bus,
  defineWorkflow,
  Logger,
  PersistedWorkflow,
  PersistenceTransaction,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  sleep,
  TransactionRolledBack,
  WorkflowKeyConflict,
  WorkflowKeyHeld,
  WorkflowKeysDuplicated,
  WorkflowKeysNotSupportedReason,
  WorkflowState,
  WorkflowStatus
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { workflowKeyTests } from '@node-ts/bus-test'
import { Pool } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { Mock } from 'typemoq'
import { TableLocked } from './error'
import { MysqlPersistence } from './mysql-persistence'
import { MysqlTransactionClient } from './mysql-persistence-transaction'
import { createTestPool, mysqlUrl, queryRows } from './test/mysql-url'

class BookingState extends WorkflowState {
  static NAME = 'booking'
  $name = BookingState.NAME

  bookingId: string
}

const Book = defineCommand('@node-ts/bus-mysql/workflow-key-book')<{
  bookingId: string
}>()

const UNKEYED: PersistedWorkflow = {
  workflowStateType: BookingState,
  lookupFields: ['bookingId']
}
const KEYED: PersistedWorkflow = { ...UNKEYED, hasKey: true }

const DATABASE_PREFIX = 'bus_workflow_key_tests_'

const createPersistence = (store: string) =>
  new MysqlPersistence({
    connection: { uri: mysqlUrl },
    databaseName: `${DATABASE_PREFIX}${store}`
  })

type Transaction = Required<PersistenceTransaction> & {
  client: MysqlTransactionClient
}

describe('MysqlPersistence', () => {
  jest.setTimeout(60_000)

  let mysql: Pool

  const dropDatabases = async () => {
    const databases = await queryRows<{ name: string }>(
      mysql,
      'select schema_name as name from information_schema.schemata where left(schema_name, ?) = ?',
      [DATABASE_PREFIX.length, DATABASE_PREFIX]
    )
    for (const { name } of databases) {
      await mysql.query(`drop database \`${name}\``)
    }
  }

  beforeAll(async () => {
    mysql = createTestPool()
    await dropDatabases()
  })

  afterAll(async () => {
    await dropDatabases()
    await mysql.end()
  })

  workflowKeyTests(createPersistence)

  const persistences: MysqlPersistence[] = []

  /**
   * Creates a persistence with a database of its own, as the version of a service without keys provisioned it
   */
  const createSut = async (store: string): Promise<MysqlPersistence> => {
    const sut = createPersistence(store)
    sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
    persistences.push(sut)
    await sut.provision({ workflows: [UNKEYED], dryRun: false })
    return sut
  }

  const provision = async (sut: MysqlPersistence): Promise<ProvisioningPlan> =>
    sut.provision({ workflows: [KEYED], dryRun: false })

  const initialize = async (
    sut: MysqlPersistence,
    workflow = KEYED
  ): Promise<unknown> =>
    sut.initialize({ workflows: [workflow], verifyResources: true }).then(
      () => undefined,
      (error: unknown) => error
    )

  const begin = async (sut: MysqlPersistence): Promise<Transaction> =>
    (await sut.beginTransaction()) as Transaction

  const newBooking = (): BookingState =>
    Object.assign(new BookingState(), {
      $workflowId: randomUUID(),
      $version: 0,
      $status: WorkflowStatus.Running,
      bookingId: randomUUID()
    })

  const insert = async (
    target: Pick<Transaction, 'insertWorkflowState'>,
    key: string
  ): Promise<unknown> =>
    target
      .insertWorkflowState(newBooking(), { key, replaceCompleted: false })
      .then(
        () => undefined,
        (error: unknown) => error
      )

  const newKey = (): string =>
    `${randomUUID()}${randomUUID()}`.replaceAll('-', '')

  const tableOf = (store: string) =>
    `\`${DATABASE_PREFIX}${store}\`.\`bus_workflow_booking\``
  const columnOf = (store: string) =>
    `MySQL column \`workflow_key\` of ${tableOf(store)}`
  const indexOf = (store: string) =>
    `MySQL index \`workflow_key\` (unique, on workflow_key) of ${tableOf(store)}`

  afterAll(async () => {
    for (const persistence of persistences) {
      await persistence.dispose()
    }
  })

  describe('when a workflow that is already stored is given a key', () => {
    describe('and its table has rows', () => {
      const store = 'upgraded'
      const before = [newBooking(), newBooking()]
      let sut: MysqlPersistence
      let errorBefore: unknown
      let errorWithoutKey: unknown
      let errorAfter: unknown

      beforeAll(async () => {
        sut = await createSut(store)
        for (const state of before) {
          await sut.saveWorkflowState(state)
        }
        errorWithoutKey = await initialize(sut, UNKEYED)
        errorBefore = await initialize(sut)
        // Several deploys may provision at once, and again
        await Promise.all([1, 2, 3].map(async () => provision(sut)))
        await provision(sut)
        errorAfter = await initialize(sut)
      })

      it('should fail at startup until it is provisioned, naming the column and index', () => {
        expect(errorWithoutKey).toBeUndefined()
        expect(errorBefore).toBeInstanceOf(ResourcesNotProvisioned)
        expect(errorBefore).toMatchObject({
          missingResources: [columnOf(store), indexOf(store)]
        })
      })

      it('should start once it is', () => {
        expect(errorAfter).toBeUndefined()
      })

      it('should keep the rows, without a key', async () => {
        const rows = await queryRows(
          mysql,
          `select id, workflow_key from ${tableOf(store)}`
        )
        expect(rows).toHaveLength(before.length)
        expect(rows).toEqual(
          expect.arrayContaining(
            before.map(({ $workflowId }) => ({
              id: $workflowId,
              workflow_key: null
            }))
          )
        )
      })

      it('should still save and update states without a key, as an old version does', async () => {
        const state = newBooking()
        await sut.saveWorkflowState(state)
        await sut.saveWorkflowState({ ...state, $version: 1 })
        const [saved] = await sut.getWorkflowState({
          workflowStateType: BookingState,
          field: 'bookingId',
          value: state.bookingId,
          includeCompleted: false
        })
        expect(saved.$version).toEqual(2)
      })
    })

    describe('and it was not provisioned again, and that is not checked', () => {
      it('should name the column and index when a state is inserted', async () => {
        const store = 'not_upgraded'
        const error = await insert(await createSut(store), newKey())
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect(error).toMatchObject({
          missingResources: [columnOf(store), indexOf(store)]
        })
      })
    })

    describe.each([
      ['is not unique', 'not_unique', 'index', 'workflow_key'],
      [
        'has another column too',
        'columns',
        'unique index',
        'workflow_key, version'
      ],
      ['is on another column', 'other', 'unique index', 'id'],
      [
        'only has the start of the key',
        'prefix',
        'unique index',
        'workflow_key(8)'
      ]
    ])(
      'and an index with the name that %s exists',
      (_, suffix, kind, columns) => {
        const store = `wrong_${suffix}`
        let errors: unknown[]

        beforeAll(async () => {
          const sut = await createSut(store)
          await mysql.query(
            `alter table ${tableOf(store)} add column workflow_key char(64) character set ascii collate ascii_bin`
          )
          await mysql.query(
            `alter table ${tableOf(store)} add ${kind} workflow_key (${columns})`
          )
          errors = [
            await provision(sut).catch((e: unknown) => e),
            await initialize(sut)
          ]
        })

        it('should fail when it is provisioned and at startup, and say to drop it', () => {
          for (const error of errors) {
            expect(error).toBeInstanceOf(ResourcesNotProvisioned)
            expect(error).toMatchObject({
              missingResources: [
                `${indexOf(store)}, whose name another index has: drop that one before you provision`
              ]
            })
          }
        })
      }
    )

    describe('and something encrypts the states that its transactions save, but not those they insert', () => {
      it('should fail at startup, rather than save them as they are', async () => {
        const sut = createPersistence('encrypted')
        const beginTransaction = sut.beginTransaction.bind(sut)
        sut.beginTransaction = async (...args) => {
          const transaction = await beginTransaction(...args)
          const save = transaction.saveWorkflowState.bind(transaction)
          return Object.assign(transaction, {
            saveWorkflowState: async (state: WorkflowState) =>
              save({ ...state, bookingId: 'encrypted' } as WorkflowState)
          })
        }
        const bus = Bus.configure()
          .withLogger(() => Mock.ofType<Logger>().object)
          .withPersistence(sut)
          .withOutbox()
          .withAutoProvision()
          .withWorkflow(
            defineWorkflow(BookingState).startedBy(
              Book,
              {
                lookup: ({ bookingId }) => bookingId,
                mapsTo: 'bookingId',
                ifRunning: 'ignore'
              },
              () => ({})
            )
          )
          .build()
        const error = await bus.initialize().catch((e: unknown) => e)
        await bus.dispose()
        expect(error).toMatchObject({
          reason: WorkflowKeysNotSupportedReason.OnlySaveOverridden,
          workflowName: BookingState.NAME
        })
      })
    })

    describe('and instances have the same key, as after the index was dropped', () => {
      const store = 'duplicated'
      const key = newKey()
      let error: unknown
      let errorOnceSolved: unknown

      beforeAll(async () => {
        const sut = await createSut(store)
        const states = [newBooking(), newBooking()]
        await provision(sut)
        await insert(sut, newKey())
        await mysql.query(
          `alter table ${tableOf(store)} drop index workflow_key`
        )
        for (const state of states) {
          await sut.saveWorkflowState(state)
        }
        await mysql.query(
          `update ${tableOf(store)} set workflow_key = ? where workflow_key is null`,
          [key]
        )
        error = await provision(sut).catch((e: unknown) => e)
        await mysql.query(
          `update ${tableOf(store)} set workflow_key = null where id = ?`,
          [states[0].$workflowId]
        )
        errorOnceSolved = await provision(sut).then(async () => initialize(sut))
      })

      it('should fail to provision, and say what to do without quoting the key', () => {
        expect(error).toBeInstanceOf(WorkflowKeysDuplicated)
        expect(error).toMatchObject({
          stateLocation: tableOf(store),
          keyField: 'workflow_key'
        })
        expect(inspect(error, { depth: null })).not.toContain(key)
      })

      it('should work once only one has it', () => {
        expect(errorOnceSolved).toBeUndefined()
      })
    })

    describe('and a transaction that uses its table is open', () => {
      const store = 'locked'
      let error: unknown
      let errorAfterRetry: unknown

      beforeAll(async () => {
        const sut = await createSut(store)
        const transaction = await begin(sut)
        await transaction.saveWorkflowState(newBooking())
        error = await provision(sut).catch((e: unknown) => e)
        await transaction.commit()
        await provision(sut)
        errorAfterRetry = await initialize(sut)
      })

      it('should give up rather than wait, naming the table', () => {
        expect(error).toBeInstanceOf(TableLocked)
        expect(error).toMatchObject({
          table: tableOf(store),
          index: 'workflow_key',
          help: expect.stringContaining('provision again')
        })
      })

      it('should add it once the transaction has ended', () => {
        expect(errorAfterRetry).toBeUndefined()
      })
    })

    describe('and it is planned', () => {
      it('should only add a column and an index to the plan', async () => {
        const sut = await createSut('planned')
        const [unkeyed, keyed] = [
          await sut.provision({ workflows: [UNKEYED], dryRun: true }),
          await sut.provision({ workflows: [KEYED], dryRun: true })
        ]
        const table = tableOf('planned')
        expect(keyed).toEqual({
          ...unkeyed,
          resources: [
            ...unkeyed.resources,
            {
              type: 'mysql-column',
              name: `${table}.\`workflow_key\``,
              properties: { table }
            },
            {
              type: 'mysql-index',
              name: 'workflow_key',
              properties: { table, keys: 'workflow_key', unique: true }
            }
          ]
        })
      })
    })
  })

  describe('when a transaction holds a key that others insert', () => {
    let sut: MysqlPersistence

    beforeAll(async () => {
      sut = await createSut('held')
      await provision(sut)
    })

    describe('and it takes long', () => {
      const SETTINGS =
        'select @@session.innodb_lock_wait_timeout as timeout, @@session.unique_checks as checks'
      const settings: unknown[] = []
      const errors: unknown[] = []
      let commitError: unknown
      let saved: unknown[]

      beforeAll(async () => {
        const key = newKey()
        const other = newBooking()
        const holder = await begin(sut)
        const waiting = await begin(sut)
        const look = async ({ client }: Pick<Transaction, 'client'>) => {
          const [rows] = await client.query(SETTINGS)
          settings.push(...(rows as unknown[]))
        }
        await waiting.client.query(
          'set session innodb_lock_wait_timeout = 33, session unique_checks = 0'
        )
        await waiting.saveWorkflowState(other)
        errors.push(await insert(waiting, newKey()))
        await look(waiting)
        errors.push(await insert(holder, key))
        // Handlers run at once, so their statements can be queued right after it
        await Promise.all([
          insert(waiting, key).then(error => errors.push(error)),
          look(waiting)
        ])
        await holder.commit()
        errors.push(await insert(waiting, key))
        await look(waiting)
        await waiting.client.query(
          'set session innodb_lock_wait_timeout = default, session unique_checks = default'
        )
        commitError = await waiting.commit().catch((e: unknown) => e)
        saved = await sut.getWorkflowState({
          workflowStateType: BookingState,
          field: 'bookingId',
          value: other.bookingId,
          includeCompleted: false
        })
      })

      it('should say so once the wait is over, and that it is taken once that is committed', () => {
        expect(errors).toEqual([
          undefined,
          undefined,
          expect.any(WorkflowKeyHeld),
          expect.any(WorkflowKeyConflict)
        ])
        expect(errors[2]).toMatchObject({ cause: { errno: 1205 } })
        expect(errors[3]).not.toBeInstanceOf(WorkflowKeyHeld)
      })

      it("should leave the session's settings as they were each time", () => {
        expect(settings).toEqual(Array(3).fill({ timeout: 33, checks: 0 }))
      })

      it('should only undo the insert', () => {
        expect(commitError).toBeUndefined()
        expect(saved).toHaveLength(1)
      })
    })

    describe('and it is rolled back while several wait', () => {
      const key = newKey()
      let outcomes: { error: unknown; commitError: unknown }[]

      beforeAll(async () => {
        const holder = await begin(sut)
        const waiting = await Promise.all([1, 2, 3].map(async () => begin(sut)))
        await insert(holder, key)
        const inserting = waiting.map(async transaction => {
          const error = await insert(transaction, key)
          const commitError = await transaction
            .commit()
            .catch((e: unknown) => e)
          return { error, commitError }
        })
        await sleep(300)
        await holder.rollback()
        outcomes = await Promise.all(inserting)
      })

      it('should let one have the key', async () => {
        const rows = await queryRows(
          mysql,
          `select 1 from ${tableOf('held')} where workflow_key = ?`,
          [key]
        )
        expect(rows).toHaveLength(1)
        expect(outcomes.filter(({ error }) => !error)).toEqual([
          { error: undefined, commitError: undefined }
        ])
      })

      it('should refuse the others with a conflict, and commit nothing of one that the server rolled back', () => {
        const refused = outcomes.filter(({ error }) => error)
        expect(refused).toHaveLength(2)
        for (const { error, commitError } of refused) {
          expect(error).toBeInstanceOf(WorkflowKeyConflict)
          if (error instanceof WorkflowKeyHeld) {
            expect(error).toMatchObject({ cause: { errno: 1213 } })
            expect(commitError).toBeInstanceOf(TransactionRolledBack)
          } else {
            expect(commitError).toBeUndefined()
          }
        }
      })
    })
  })
})
