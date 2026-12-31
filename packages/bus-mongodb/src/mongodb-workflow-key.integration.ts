import {
  Bus,
  defineWorkflow,
  Logger,
  PersistedWorkflow,
  Persistence,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  sleep,
  WorkflowKeyHeld,
  WorkflowKeysDuplicated,
  WorkflowKeysNotSupportedReason,
  WorkflowState,
  WorkflowStatus
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { workflowKeyTests } from '@node-ts/bus-test'
import { IndexSpecification, MongoClient } from 'mongodb'
import { randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { Mock } from 'typemoq'
import { MongodbPersistence } from './mongodb-persistence'

const connection =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'

const STORE_PREFIX = 'workflow_key_tests_'

class BookingState extends WorkflowState {
  static NAME = 'booking'
  $name = BookingState.NAME

  bookingId: string
}

const Book = defineCommand('@node-ts/bus-mongodb/workflow-key-book')<{
  bookingId: string
}>()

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

  const dropDatabases = async () => {
    const { databases } = await client.db().admin().listDatabases()
    for (const { name } of databases) {
      if (name.startsWith(STORE_PREFIX)) {
        await client.db(name).dropDatabase()
      }
    }
  }

  beforeAll(dropDatabases)

  afterAll(async () => {
    await dropDatabases()
    await client.close()
  })

  const keyIndexIn = ({ resources }: ProvisioningPlan) =>
    resources.find(
      ({ type, properties }) =>
        type === 'mongodb-index' &&
        properties?.unique === true &&
        JSON.stringify(properties).includes('"key"')
    )!

  workflowKeyTests(createPersistence, {
    holdIndexBuild: async (store, plan) => {
      const { name: index, properties } = keyIndexIn(plan)
      const databaseName = `${STORE_PREFIX}${store}`
      const collection = client
        .db(databaseName)
        .collection(
          (properties!.collection as string).slice(databaseName.length + 1)
        )
      const documents = Array.from({ length: 20_000 }, (_, n) => ({
        id: String(n),
        version: 1,
        data: { pad: 'x'.repeat(100) }
      }))
      const session = client.startSession()
      // A build only finishes once no transaction uses the collection, and one can begin while it reads the documents.
      // Read more of them if it was done before that.
      for (;;) {
        await collection.insertMany(
          documents.map(document => ({ ...document }))
        )
        let isDone = false
        const build = collection
          .createIndex(
            { key: 1 },
            {
              name: index,
              unique: true,
              partialFilterExpression: { key: { $exists: true } }
            }
          )
          .finally(() => {
            isDone = true
          })
        const isListed = async () =>
          (await collection.listIndexes().toArray()).some(
            listed => listed.name === index
          )
        while (!isDone && !(await isListed())) {
          // Asks again at once, since a build is short
        }
        session.startTransaction()
        await collection.updateOne(
          { id: '0' },
          { $set: { version: 2 } },
          { session }
        )
        await sleep(300)
        if (!isDone) {
          return async () => {
            await session.abortTransaction()
            await session.endSession()
            await build
          }
        }
        await session.abortTransaction()
        await collection.dropIndex(index)
      }
    }
  })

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
        const { name } = keyIndexIn(
          await sut.provision({ workflows: [KEYED], dryRun: true })
        )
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
      const key = 'b'.repeat(64)
      let error: unknown
      let errorOnceSolved: unknown

      beforeAll(async () => {
        const sut = await createSut(store)
        const [first, second] = [newBooking(), newBooking()]
        await sut.saveWorkflowState(first)
        await sut.saveWorkflowState(second)
        await collectionOf(store).updateMany({}, { $set: { key } })
        error = await provision(sut).catch((e: unknown) => e)
        await collectionOf(store).updateOne(
          { id: first.$workflowId },
          { $unset: { key: '' } }
        )
        errorOnceSolved = await provision(sut).then(async () => initialize(sut))
      })

      it('should fail to provision, and say what to do without quoting the key', () => {
        expect(error).toBeInstanceOf(WorkflowKeysDuplicated)
        expect(error).toMatchObject({
          stateLocation: `${STORE_PREFIX}${store}.booking`,
          keyField: 'key'
        })
        expect(inspect(error, { depth: null })).not.toContain(key)
      })

      it('should work once only one has it', () => {
        expect(errorOnceSolved).toBeUndefined()
      })
    })

    describe('and two transactions replace a completed instance at once', () => {
      it('should throw WorkflowKeyHeld with the error that says to run the transaction again', async () => {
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
        expect(error).toBeInstanceOf(WorkflowKeyHeld)
        expect(error).toMatchObject({ cause: { code: 112 } })
      })
    })
  })
})
