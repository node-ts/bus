import {
  Logger,
  PersistedWorkflow,
  Persistence,
  ResourcesNotProvisioned,
  WorkflowKeyConflict,
  WorkflowState,
  WorkflowStatus
} from '@node-ts/bus-core'
import { workflowKeyTests } from '@node-ts/bus-test'
import { IndexSpecification, MongoClient } from 'mongodb'
import { randomUUID } from 'node:crypto'
import { Mock } from 'typemoq'
import { MongodbPersistence } from './mongodb-persistence'

const connection =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'

const STORE_PREFIX = 'workflow_'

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

const createPersistence = (store: string) =>
  new MongodbPersistence({
    connection,
    databaseName: `${STORE_PREFIX}${store}`
  })

describe('MongodbPersistence', () => {
  jest.setTimeout(60_000)

  const client = new MongoClient(connection)

  beforeAll(async () => {
    const { databases } = await client.db().admin().listDatabases()
    for (const { name } of databases) {
      if (name.startsWith(STORE_PREFIX)) {
        await client.db(name).dropDatabase()
      }
    }
  })

  afterAll(async () => client.close())

  workflowKeyTests(createPersistence)

  describe('when a workflow that is already stored is given a key', () => {
    const persistences: MongodbPersistence[] = []

    /**
     * Creates a persistence with a database of its own, as the version of a service without keys provisioned it
     */
    const createSut = async (store: string): Promise<Required<Persistence>> => {
      const sut = createPersistence(store)
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      persistences.push(sut)
      await sut.provision({ workflows: [UNKEYED], dryRun: false })
      return sut as unknown as Required<Persistence>
    }

    const provision = async (sut: Required<Persistence>) =>
      sut.provision({ workflows: [KEYED], dryRun: false })

    const initialize = async (
      sut: Required<Persistence>,
      workflow = KEYED
    ): Promise<unknown> =>
      sut.initialize({ workflows: [workflow], verifyResources: true }).then(
        () => undefined,
        (error: unknown) => error
      )

    const newBooking = (
      $status: WorkflowStatus = WorkflowStatus.Running
    ): BookingState =>
      Object.assign(new BookingState(), {
        $workflowId: randomUUID(),
        $version: 0,
        $status,
        bookingId: randomUUID()
      })

    const collectionOf = (store: string) =>
      client.db(`${STORE_PREFIX}${store}`).collection('booking')

    afterAll(async () => {
      for (const persistence of persistences) {
        await persistence.dispose({ signal: new AbortController().signal })
      }
    })

    describe('and its collection has documents', () => {
      const store = 'upgraded'
      let sut: Required<Persistence>
      let errorBefore: unknown
      let errorWithoutKey: unknown
      let errorAfter: unknown

      beforeAll(async () => {
        sut = await createSut(store)
        await sut.saveWorkflowState(newBooking())
        await sut.saveWorkflowState(newBooking())
        errorWithoutKey = await initialize(sut, UNKEYED)
        errorBefore = await initialize(sut)
        // Several deploys may provision at once, and again
        await Promise.all([1, 2, 3].map(async () => provision(sut)))
        await provision(sut)
        errorAfter = await initialize(sut)
      })

      it('should fail at startup until it is provisioned, naming the index', () => {
        expect(errorWithoutKey).toBeUndefined()
        expect(errorBefore).toBeInstanceOf(ResourcesNotProvisioned)
        expect(errorBefore).toMatchObject({
          missingResources: [expect.stringContaining('booking')]
        })
      })

      it('should start once it is', () => {
        expect(errorAfter).toBeUndefined()
      })

      it('should still save states without a key, as an old version does', async () => {
        await sut.saveWorkflowState(newBooking())
        expect(
          await collectionOf(store).countDocuments({ key: { $exists: false } })
        ).toEqual(3)
      })
    })

    describe.each([
      [
        'is not unique',
        'wrong_not_unique',
        { partialFilterExpression: { key: { $exists: true } } }
      ],
      [
        // The second document without a key would be refused
        'does not leave out documents without a key',
        'wrong_not_partial',
        { unique: true }
      ]
    ])('and an index with the name that %s exists', (_, store, options) => {
      it('should fail at startup, naming the option', async () => {
        const sut = await createSut(store)
        const { resources } = await sut.provision({
          workflows: [KEYED],
          dryRun: true
        })
        const { name } = resources.find(
          ({ type, properties }) =>
            type === 'mongodb-index' &&
            properties?.unique === true &&
            JSON.stringify(properties).includes('"key"')
        )!
        await collectionOf(store).createIndex(
          { key: 1 } satisfies IndexSpecification,
          { name, ...options }
        )
        // MongoDB refuses to create it with other options
        const error = await provision(sut).then(
          async () => initialize(sut),
          async () => initialize(sut)
        )
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect(JSON.stringify(error)).toContain('partialFilterExpression')
      })
    })

    describe('and two transactions replace a completed instance at once', () => {
      it('should throw WorkflowKeyConflict with the error that says to run the transaction again', async () => {
        const sut = await createSut('replaced')
        await provision(sut)
        const key = 'a'.repeat(64)
        await sut.insertWorkflowState(newBooking(WorkflowStatus.Complete), {
          key,
          replaceCompleted: false
        })
        const [first, second] = [
          await sut.beginTransaction(),
          await sut.beginTransaction()
        ]
        const options = { key, replaceCompleted: true }
        await first.insertWorkflowState!(newBooking(), options)
        const error = await second.insertWorkflowState!(
          newBooking(),
          options
        ).catch((e: unknown) => e)
        await second.rollback()
        await first.commit()
        expect(error).toBeInstanceOf(WorkflowKeyConflict)
        expect(error).toMatchObject({ cause: { code: 112 } })
      })
    })
  })
})
