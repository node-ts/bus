import {
  Logger,
  PersistedWorkflow,
  Persistence,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  WorkflowState,
  WorkflowStatus
} from '@node-ts/bus-core'
import { workflowKeyTests } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { Pool, PoolClient } from 'pg'
import { Mock } from 'typemoq'
import { WorkflowTableLocked } from './error'
import { PostgresPersistence } from './postgres-persistence'

class BookingState extends WorkflowState {
  static NAME = 'booking'
  $name = BookingState.NAME

  bookingId: string
}

const UNKEYED: PersistedWorkflow = {
  workflowStateType: BookingState,
  lookupFields: ['bookingId']
}
const KEYED: PersistedWorkflow = { ...UNKEYED, hasKey: true }

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const STORE_PREFIX = 'workflow_'

const createPersistence = (store: string) =>
  new PostgresPersistence({
    connection: { connectionString },
    schemaName: `${STORE_PREFIX}${store}`
  })

describe('PostgresPersistence', () => {
  jest.setTimeout(60_000)

  const pool = new Pool({ connectionString })

  beforeAll(async () => {
    const { rows } = await pool.query<{ nspname: string }>(
      'select nspname from pg_namespace where starts_with(nspname, $1)',
      [STORE_PREFIX]
    )
    for (const { nspname } of rows) {
      await pool.query(`drop schema "${nspname}" cascade`)
    }
  })

  afterAll(async () => pool.end())

  workflowKeyTests(createPersistence)

  describe('when a workflow that is already stored is given a key', () => {
    const persistences: PostgresPersistence[] = []

    /**
     * Creates a persistence with a schema of its own, as the version of a service without keys provisioned it
     */
    const createSut = async (store: string): Promise<Required<Persistence>> => {
      const sut = createPersistence(store)
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      persistences.push(sut)
      await sut.provision({ workflows: [UNKEYED], dryRun: false })
      return sut as unknown as Required<Persistence>
    }

    const provision = async (
      sut: Required<Persistence>
    ): Promise<ProvisioningPlan> =>
      sut.provision({ workflows: [KEYED], dryRun: false })

    const initialize = async (
      sut: Required<Persistence>,
      workflow = KEYED
    ): Promise<unknown> =>
      sut.initialize({ workflows: [workflow], verifyResources: true }).then(
        () => undefined,
        (error: unknown) => error
      )

    const newBooking = (): BookingState =>
      Object.assign(new BookingState(), {
        $workflowId: randomUUID(),
        $version: 0,
        $status: WorkflowStatus.Running,
        bookingId: randomUUID()
      })

    const insert = async (sut: Required<Persistence>, key: string) =>
      sut.insertWorkflowState(newBooking(), { key, replaceCompleted: false })

    const tableOf = (store: string) => `"${STORE_PREFIX}${store}"."booking"`
    const COLUMN = 'Postgres column "workflow_key" of '
    const INDEX = 'Postgres index '

    afterAll(async () => {
      for (const persistence of persistences) {
        await persistence.dispose({ signal: new AbortController().signal })
      }
    })

    describe('and its table has rows', () => {
      const store = 'upgraded'
      const before = [newBooking(), newBooking()]
      let sut: Required<Persistence>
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
          missingResources: [
            `${COLUMN}${tableOf(store)}`,
            expect.stringMatching(/^Postgres index .*unique, on workflow_key/)
          ]
        })
      })

      it('should start once it is', () => {
        expect(errorAfter).toBeUndefined()
      })

      it('should keep the rows, without a key', async () => {
        const { rows } = await pool.query(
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
        const sut = await createSut(store)
        const error = await insert(sut, 'key').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect(error).toMatchObject({
          missingResources: [
            `${COLUMN}${tableOf(store)}`,
            expect.stringContaining(INDEX)
          ]
        })
      })
    })

    describe.each([
      [
        'is not unique',
        'wrong_not_unique',
        'index',
        'where workflow_key is not null'
      ],
      [
        'leaves out other rows',
        'wrong_predicate',
        'unique index',
        `where data->>'$status' = 'running'`
      ]
    ])(
      'and an index with the name that %s exists',
      (_, store, kind, predicate) => {
        let sut: Required<Persistence>
        let error: unknown

        beforeAll(async () => {
          sut = await createSut(store)
          const { resources } = await sut.provision({
            workflows: [KEYED],
            dryRun: true
          })
          const { name } = resources.find(
            ({ type, properties }) =>
              type === 'postgres-index' && properties?.keys === 'workflow_key'
          )!
          await pool.query(`
            alter table ${tableOf(store)} add column workflow_key text;
            create ${kind} "${name}" on ${tableOf(store)} (workflow_key) ${predicate};
          `)
          await provision(sut)
          error = await initialize(sut)
        })

        it('should fail at startup, and say to drop it', () => {
          expect(error).toBeInstanceOf(ResourcesNotProvisioned)
          expect(error).toMatchObject({
            missingResources: [
              expect.stringMatching(/drop that one before you provision$/)
            ]
          })
        })

        it('should refuse to insert, rather than start two instances', async () => {
          await expect(insert(sut, 'key')).rejects.toBeInstanceOf(
            ResourcesNotProvisioned
          )
        })
      }
    )

    describe('and a transaction that uses its table is open', () => {
      const store = 'locked'
      let transaction: PoolClient
      let error: unknown
      let longestSaveMs = 0
      let errorAfterRetry: unknown

      beforeAll(async () => {
        const sut = await createSut(store)
        transaction = await pool.connect()
        await transaction.query('begin')
        await transaction.query(`select * from ${tableOf(store)}`)
        let isProvisioning = true
        const provisioning = provision(sut)
          .catch((e: unknown) => {
            error = e
          })
          .finally(() => {
            isProvisioning = false
          })
        while (isProvisioning) {
          const startedAt = Date.now()
          await sut.saveWorkflowState(newBooking())
          longestSaveMs = Math.max(longestSaveMs, Date.now() - startedAt)
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        await provisioning
        await transaction.query('commit')
        transaction.release()
        await provision(sut)
        errorAfterRetry = await initialize(sut)
      })

      it('should give up rather than wait, naming the table and what it could not add', () => {
        expect(error).toBeInstanceOf(WorkflowTableLocked)
        expect(error).toMatchObject({
          table: tableOf(store),
          adds: 'column "workflow_key"',
          help: expect.stringContaining('provision again')
        })
      })

      it('should only hold up the messages of the workflow for a moment', () => {
        expect(longestSaveMs).toBeLessThan(5_000)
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
        const added = keyed.resources.filter(
          resource =>
            !unkeyed.resources.some(
              other => JSON.stringify(other) === JSON.stringify(resource)
            )
        )
        const table = tableOf('planned')
        expect(added).toEqual([
          {
            type: 'postgres-column',
            name: `${table}."workflow_key"`,
            properties: { table }
          },
          {
            type: 'postgres-index',
            name: expect.any(String),
            properties: {
              table,
              keys: 'workflow_key',
              predicate: 'workflow_key is not null',
              unique: true
            }
          }
        ])
        expect({ ...keyed, resources: unkeyed.resources }).toEqual(unkeyed)
      })
    })
  })
})
