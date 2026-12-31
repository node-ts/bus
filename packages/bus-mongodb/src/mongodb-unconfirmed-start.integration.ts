import {
  Bus,
  BusInstance,
  defineWorkflow,
  handlerFor,
  InMemoryQueue,
  InsertWorkflowStateOptions,
  Logger,
  PersistedWorkflow,
  Persistence,
  WorkflowKeyConflict,
  WorkflowKeyHeld,
  WorkflowState,
  WorkflowStatus
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { Document, MongoClient } from 'mongodb'
import { randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { Mock } from 'typemoq'
import { MongodbPersistence } from './mongodb-persistence'

const connection =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'

const DATABASE_NAME = 'workflow_unconfirmed_start_tests'

/**
 * A write concern that only a member with the tag of the same name can confirm
 */
const WRITE_CONCERN = 'busMongodbTests'

/**
 * A member that never answers. It has no vote, so nothing else on the server waits for it.
 */
const SILENT_MEMBER = {
  _id: 200,
  host: 'localhost:1',
  votes: 0,
  priority: 0,
  hidden: true,
  tags: { [WRITE_CONCERN]: 'silent' }
}

class DeliveryState extends WorkflowState {
  static NAME = 'delivery'
  $name = DeliveryState.NAME

  deliveryId: string
}

const Deliver = defineCommand(
  '@node-ts/bus-mongodb/unconfirmed-start-deliver'
)<{
  deliveryId: string
}>()

const Charge = defineCommand('@node-ts/bus-mongodb/unconfirmed-start-charge')<{
  deliveryId: string
}>()

const WORKFLOW: PersistedWorkflow = {
  workflowStateType: DeliveryState,
  lookupFields: ['deliveryId'],
  hasKey: true
}

interface ReplicaSetConfig extends Document {
  version: number
  term?: number
  members: (Document & { _id: number; tags?: Record<string, string> })[]
  settings: Document
}

/**
 * Starts whose write concern isn't met for longer than a start waits for a held key, as when the secondaries of a replica
 * set lag. One server can't lag behind itself, so they wait for a member that isn't there, until the others get its tag.
 */
describe('MongodbPersistence', () => {
  jest.setTimeout(60_000)

  const client = new MongoClient(connection)
  const deliveries = client.db(DATABASE_NAME).collection('delivery')
  let originalConfig: ReplicaSetConfig
  let releases: Promise<void>[] = []

  const reconfigure = async (
    change: (config: ReplicaSetConfig) => ReplicaSetConfig
  ): Promise<void> => {
    const admin = client.db('admin')
    const { config } = (await admin.command({ replSetGetConfig: 1 })) as {
      config: ReplicaSetConfig
    }
    const { term: _term, ...changed } = change(config)
    await admin.command({
      replSetReconfig: { ...changed, version: config.version + 1 }
    })
  }

  const holdConfirmations = async () =>
    reconfigure(config => ({
      ...config,
      members: [...originalConfig.members, SILENT_MEMBER],
      settings: {
        ...config.settings,
        getLastErrorModes: { [WRITE_CONCERN]: { [WRITE_CONCERN]: 1 } }
      }
    }))

  const releaseConfirmations = async () =>
    reconfigure(config => ({
      ...config,
      members: config.members.map(member => ({
        ...member,
        tags: { ...member.tags, [WRITE_CONCERN]: String(member._id) }
      }))
    }))

  /**
   * Creates a persistence whose writes aren't confirmed until its first insert has been answered
   */
  const createSut = (): Required<Persistence> => {
    const unconfirmed = new MongoClient(connection, {
      // The driver's type leaves out names of custom write concerns
      writeConcern: { w: WRITE_CONCERN as 'majority' },
      monitorCommands: true
    })
    let isReleased = false
    unconfirmed.on('commandSucceeded', ({ commandName }) => {
      if (commandName === 'insert' && !isReleased) {
        isReleased = true
        releases.push(releaseConfirmations())
      }
    })
    const sut = new MongodbPersistence(
      { connection, databaseName: DATABASE_NAME },
      unconfirmed
    )
    sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
    return sut as unknown as Required<Persistence>
  }

  const newDelivery = (
    $status: WorkflowStatus = WorkflowStatus.Running
  ): DeliveryState =>
    Object.assign(new DeliveryState(), {
      $workflowId: randomUUID(),
      $version: 0,
      $status,
      deliveryId: randomUUID()
    })

  /**
   * Inserts a state while writes aren't confirmed
   */
  const insertUnconfirmed = async (
    state: DeliveryState,
    options: InsertWorkflowStateOptions
  ): Promise<unknown> => {
    const sut = createSut()
    await sut.initialize({ workflows: [WORKFLOW], verifyResources: true })
    await holdConfirmations()
    try {
      return await sut.insertWorkflowState(state, options).then(
        () => undefined,
        (error: unknown) => error
      )
    } finally {
      await Promise.all(releases)
      await sut.dispose({ signal: new AbortController().signal })
    }
  }

  const confirmed = new MongodbPersistence({
    connection,
    databaseName: DATABASE_NAME
  }) as unknown as Required<Persistence>

  beforeAll(async () => {
    await client.db(DATABASE_NAME).dropDatabase()
    const { config } = await client.db('admin').command({ replSetGetConfig: 1 })
    originalConfig = config as ReplicaSetConfig
    confirmed.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
    await confirmed.provision({ workflows: [WORKFLOW], dryRun: false })
  })

  beforeEach(() => {
    releases = []
  })

  afterAll(async () => {
    await reconfigure(() => originalConfig)
    await client.db(DATABASE_NAME).dropDatabase()
    await confirmed.dispose({ signal: new AbortController().signal })
    await client.close()
  })

  describe('when a start by a key without the outbox is saved, but not confirmed for a while', () => {
    const deliveryId = randomUUID()
    const charges: string[] = []
    let bus: BusInstance

    beforeAll(async () => {
      const queue = new InMemoryQueue({ receiveTimeoutMs: 50 })
      bus = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withInterruptSignals([])
        .withTransport(queue)
        .withPersistence(createSut())
        .withHandler(
          handlerFor(Charge, message => {
            charges.push(message.deliveryId)
          })
        )
        .withWorkflow(
          defineWorkflow(DeliveryState).startedBy(
            Deliver,
            {
              lookup: message => message.deliveryId,
              mapsTo: 'deliveryId',
              ifRunning: 'ignore'
            },
            async (message, _state, ctx) => {
              await ctx.send(Charge({ deliveryId: message.deliveryId }))
              return {}
            }
          )
        )
        .build()
      await bus.initialize()
      await bus.start()
      await holdConfirmations()
      await bus.send(Deliver({ deliveryId }))
      await queue.idle()
      await Promise.all(releases)
    })

    afterAll(async () => bus.dispose())

    it('should start one instance', async () => {
      expect(
        await deliveries.countDocuments({ 'data.deliveryId': deliveryId })
      ).toEqual(1)
    })

    it('should send what its handler sent, once', () => {
      expect(charges).toEqual([deliveryId])
    })
  })

  describe('when a state is inserted, but not confirmed for a while', () => {
    describe('and another state has its key', () => {
      const key = 'a'.repeat(64)
      const state = newDelivery()
      let error: unknown

      beforeAll(async () => {
        await confirmed.insertWorkflowState(newDelivery(), {
          key,
          replaceCompleted: false
        })
        error = await insertUnconfirmed(state, { key, replaceCompleted: false })
      })

      it('should throw WorkflowKeyConflict rather than say the key is held, without quoting it', () => {
        expect(error).toBeInstanceOf(WorkflowKeyConflict)
        expect(error).not.toBeInstanceOf(WorkflowKeyHeld)
        expect(inspect(error, { depth: null })).not.toContain(key)
      })

      it('should not save it', async () => {
        expect(
          await deliveries.countDocuments({ id: state.$workflowId })
        ).toEqual(0)
      })
    })

    describe('and it replaces a completed state', () => {
      const key = 'b'.repeat(64)
      const state = newDelivery()
      let error: unknown

      beforeAll(async () => {
        await confirmed.insertWorkflowState(
          newDelivery(WorkflowStatus.Complete),
          { key, replaceCompleted: false }
        )
        error = await insertUnconfirmed(state, { key, replaceCompleted: true })
      })

      it('should save it with the key', async () => {
        expect(error).toBeUndefined()
        expect(await deliveries.find({ key }).toArray()).toMatchObject([
          { id: state.$workflowId }
        ])
      })
    })
  })
})
