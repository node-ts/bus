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
  WorkflowKeysNotSupportedReason,
  WorkflowState,
  WorkflowStatus
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { workflowKeyTests } from '@node-ts/bus-test'
import { Pool } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { Mock } from 'typemoq'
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
    key: string,
    { state = newBooking(), replaceCompleted = false } = {}
  ): Promise<unknown> =>
    target.insertWorkflowState(state, { key, replaceCompleted }).then(
      () => undefined,
      (error: unknown) => error
    )

  const newKey = (): string =>
    `${randomUUID()}${randomUUID()}`.replaceAll('-', '')

  const newCompletedBooking = (): BookingState => ({
    ...newBooking(),
    $status: WorkflowStatus.Complete
  })

  const tableOf = (store: string) =>
    `\`${DATABASE_PREFIX}${store}\`.\`bus_workflow_booking\``
  const keysTableOf = (store: string) =>
    `\`${DATABASE_PREFIX}${store}\`.\`bus_instance_keys\``

  /**
   * Reads which of some instances are stored
   */
  const findStored = async (
    store: string,
    states: BookingState[]
  ): Promise<string[]> => {
    const rows = await queryRows<{ id: string }>(
      mysql,
      `select id from ${tableOf(store)} where id in (?)`,
      [states.map(({ $workflowId }) => $workflowId)]
    )
    return rows.map(({ id }) => id)
  }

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

      it('should fail at startup until it is provisioned, naming the table of keys', () => {
        expect(errorWithoutKey).toBeUndefined()
        expect(errorBefore).toBeInstanceOf(ResourcesNotProvisioned)
        expect(errorBefore).toMatchObject({
          missingResources: [`MySQL table ${keysTableOf(store)}`]
        })
      })

      it('should start once it is', () => {
        expect(errorAfter).toBeUndefined()
      })

      it('should keep the rows, and leave their table as it was', async () => {
        expect(await findStored(store, before)).toHaveLength(before.length)
        const columns = await queryRows<{ name: string }>(
          mysql,
          `select column_name as name from information_schema.columns
            where table_schema = ? and table_name = 'bus_workflow_booking' order by ordinal_position`,
          [`${DATABASE_PREFIX}${store}`]
        )
        expect(columns.map(({ name }) => name)).toEqual([
          'id',
          'version',
          'status',
          'lookups',
          'data',
          expect.stringMatching(/^lookup_bookingId_/)
        ])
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
      it('should name the table when a state is inserted', async () => {
        const store = 'not_upgraded'
        const error = await insert(await createSut(store), newKey())
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect(error).toMatchObject({
          missingResources: [`MySQL table ${keysTableOf(store)}`]
        })
      })
    })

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

    describe('and it is planned', () => {
      it('should only add a table to the plan, and what the service may do with it', async () => {
        const sut = await createSut('planned')
        const [unkeyed, keyed] = [
          await sut.provision({ workflows: [UNKEYED], dryRun: true }),
          await sut.provision({ workflows: [KEYED], dryRun: true })
        ]
        const table = keysTableOf('planned')
        const added = [
          {
            type: 'mysql-table',
            name: table,
            properties: {
              stores: 'the instance that has each key of a workflow'
            }
          },
          {
            type: 'mysql-index',
            name: 'id',
            properties: { table, keys: 'id' }
          }
        ]
        const grant = `GRANT SELECT, INSERT, UPDATE ON ${table} TO <runtime_user>;`
        expect(keyed.resources).toEqual(expect.arrayContaining(added))
        expect(keyed.runtimePermissions?.document).toContain(grant)
        expect({
          ...keyed,
          resources: keyed.resources.filter(
            ({ name, properties }) =>
              name !== table && properties?.table !== table
          ),
          runtimePermissions: {
            ...keyed.runtimePermissions,
            document: (keyed.runtimePermissions?.document as string[]).filter(
              statement => statement !== grant
            )
          }
        }).toEqual(unkeyed)
      })
    })

    describe("and its state is called keys, so that its table's name is like that of the keys", () => {
      class KeysState extends WorkflowState {
        $name = 'instance_keys'
        bookingId: string
      }

      it('should keep them apart', async () => {
        const sut = await createSut('named')
        const workflows = ['keys', 'instance_keys'].map(
          (name): PersistedWorkflow => ({
            workflowStateType: class extends KeysState {
              $name = name
            },
            lookupFields: ['bookingId'],
            hasKey: true
          })
        )
        const { resources } = await sut.provision({ workflows, dryRun: false })
        const tables = resources
          .filter(({ type }) => type === 'mysql-table')
          .map(({ name }) => name)
        expect(new Set(tables).size).toEqual(5)
        const state = Object.assign(newBooking(), { $name: 'keys' })
        expect(await insert(sut, newKey(), { state })).toBeUndefined()
      })
    })
  })

  describe('when a state is inserted with a key that another has', () => {
    const store = 'taken'
    let sut: MysqlPersistence

    beforeAll(async () => {
      sut = await createSut(store)
      await provision(sut)
    })

    describe.each([
      ['is running', newBooking, false, false],
      ['is running, and completed ones are replaced', newBooking, true, false],
      ['has completed', newCompletedBooking, false, false],
      ['has completed and is replaced', newCompletedBooking, true, true]
    ])('and that %s', (_, createHolder, replaceCompleted, isReplaced) => {
      const key = newKey()
      const holder = createHolder()
      const [state, next] = [newBooking(), newBooking()]
      let error: unknown
      let errorOfNext: unknown

      beforeAll(async () => {
        await insert(sut, key, { state: holder })
        error = await insert(sut, key, { state, replaceCompleted })
        errorOfNext = await insert(sut, key, { state: next, replaceCompleted })
      })

      it(`should ${isReplaced ? 'insert it, and keep the completed one' : 'refuse it with a conflict'}`, async () => {
        if (isReplaced) {
          expect(error).toBeUndefined()
        } else {
          expect(error).toBeInstanceOf(WorkflowKeyConflict)
          expect(error).not.toBeInstanceOf(WorkflowKeyHeld)
        }
        expect((await findStored(store, [holder, state])).sort()).toEqual(
          [holder, ...(isReplaced ? [state] : [])]
            .map(({ $workflowId }) => $workflowId)
            .sort()
        )
      })

      it('should refuse the next', async () => {
        expect(errorOfNext).toBeInstanceOf(WorkflowKeyConflict)
        expect(await findStored(store, [next])).toEqual([])
      })
    })

    describe('and the row of that was deleted by hand', () => {
      it('should insert it, and then refuse others again', async () => {
        const key = newKey()
        const holder = newBooking()
        await insert(sut, key, { state: holder })
        await mysql.query(`delete from ${tableOf(store)} where id = ?`, [
          holder.$workflowId
        ])
        expect(await insert(sut, key)).toBeUndefined()
        expect(await insert(sut, key)).toBeInstanceOf(WorkflowKeyConflict)
      })
    })

    describe('and only its key was deleted by hand', () => {
      it('should insert it, and keep the other', async () => {
        const key = newKey()
        const [holder, state] = [newCompletedBooking(), newBooking()]
        await insert(sut, key, { state: holder })
        await mysql.query(`delete from ${keysTableOf(store)} where id = ?`, [
          holder.$workflowId
        ])
        expect(await insert(sut, key, { state })).toBeUndefined()
        expect(await findStored(store, [holder, state])).toHaveLength(2)
      })
    })

    describe('and the transaction goes on for long after that', () => {
      it('should leave the instance that has it free for others to update', async () => {
        const key = newKey()
        const holder = newBooking()
        await insert(sut, key, { state: holder })
        const refused = await begin(sut)
        const error = await insert(refused, key, { replaceCompleted: true })
        const updating = await begin(sut)
        await updating.client.query('set session innodb_lock_wait_timeout = 1')
        const updateError = await updating
          .saveWorkflowState({ ...holder, $version: 1 })
          .catch((e: unknown) => e)
        await updating.client.query(
          'set session innodb_lock_wait_timeout = default'
        )
        await updating.commit()
        await refused.rollback()
        expect(error).toBeInstanceOf(WorkflowKeyConflict)
        expect(updateError).toBeUndefined()
      })
    })

    describe('and it is replaced by a transaction that takes long', () => {
      const others = Array.from({ length: 20 }, newBooking)
      const completed = Array.from({ length: 20 }, () => ({
        key: newKey(),
        state: newCompletedBooking()
      }))
      let heldError: unknown
      let errors: unknown[]

      beforeAll(async () => {
        // A store with few keys, since a lock on what's next to one would cover most others
        const quiet = await createSut('neighbours')
        await provision(quiet)
        const key = newKey()
        await insert(quiet, key, { state: newCompletedBooking() })
        const holder = await begin(quiet)
        await insert(holder, key, { replaceCompleted: true })
        errors = await Promise.all(
          others.map(async state => insert(quiet, newKey(), { state }))
        )
        for (const other of completed) {
          await insert(quiet, other.key, other)
        }
        errors.push(
          ...(await Promise.all(
            completed.map(async other =>
              insert(quiet, other.key, { replaceCompleted: true })
            )
          ))
        )
        heldError = await insert(quiet, key, { replaceCompleted: true })
        await holder.commit()
      })

      it('should hold up those for the same key', () => {
        expect(heldError).toBeInstanceOf(WorkflowKeyHeld)
      })

      it('should not hold up those for other keys', () => {
        expect(errors).toEqual(Array(40).fill(undefined))
      })
    })

    describe('and as many replace their own completed one in transactions at once', () => {
      it('should insert them all', async () => {
        const keys = Array.from({ length: 8 }, newKey)
        for (const key of keys) {
          await insert(sut, key, { state: newCompletedBooking() })
        }
        const transactions = await Promise.all(keys.map(async () => begin(sut)))
        const errors = await Promise.all(
          keys.map(async (key, i) =>
            insert(transactions[i], key, { replaceCompleted: true })
          )
        )
        await Promise.all(transactions.map(async each => each.commit()))
        expect(errors).toEqual(Array(keys.length).fill(undefined))
      })
    })
  })

  describe('when the sessions of the pool check neither unique nor foreign keys', () => {
    it('should not let the first start hold up those for other keys', async () => {
      const sut = await createSut('unchecked')
      await provision(sut)
      const transactions = [await begin(sut), await begin(sut)]
      for (const { client } of transactions) {
        await client.query(
          'set session unique_checks = 0, session foreign_key_checks = 0'
        )
      }
      const errors: unknown[] = []
      for (const transaction of transactions) {
        errors.push(await insert(transaction, newKey()))
      }
      for (const transaction of transactions) {
        await transaction.client.query(
          'set session unique_checks = default, session foreign_key_checks = default'
        )
        await transaction.commit()
      }
      const rows = await queryRows(
        mysql,
        `select 1 from ${tableOf('unchecked')}`
      )
      expect(errors).toEqual([undefined, undefined])
      expect(rows).toHaveLength(2)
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

    describe('and it is committed while several wait', () => {
      it('should refuse them with a conflict, and end none of their transactions', async () => {
        const key = newKey()
        const holder = await begin(sut)
        const waiting = await Promise.all([1, 2, 3].map(async () => begin(sut)))
        await insert(holder, key)
        const inserting = waiting.map(async transaction => {
          const error = await insert(transaction, key)
          return {
            isHeld: error instanceof WorkflowKeyHeld,
            isConflict: error instanceof WorkflowKeyConflict,
            commitError: await transaction.commit().catch((e: unknown) => e)
          }
        })
        await sleep(300)
        await holder.commit()
        expect(await Promise.all(inserting)).toEqual(
          Array(3).fill({
            isHeld: false,
            isConflict: true,
            commitError: undefined
          })
        )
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
        expect(await insert(sut, key)).toBeInstanceOf(WorkflowKeyConflict)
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
