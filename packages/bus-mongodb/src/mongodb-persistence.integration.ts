import {
  Bus,
  BusInstance,
  defineWorkflow,
  INBOX_RETENTION_MS,
  InMemoryQueue,
  Logger,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  serializeError,
  sleep,
  WorkflowState,
  WorkflowStateVersionConflict,
  WorkflowStatus
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import {
  inboxTests,
  outboxTests,
  scheduledMessageRoundTripTests,
  workflowStateRoundTripTests
} from '@node-ts/bus-test'
import {
  Collection,
  Db,
  Document,
  MongoClient,
  MongoErrorLabel,
  MongoServerError
} from 'mongodb'
import { randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { It, Mock, Times } from 'typemoq'
import {
  messageTypes,
  TestCommand,
  TestWorkflow,
  TestWorkflowState
} from '../test'
import { MongodbConfiguration } from './mongodb-configuration'
import { MongodbPersistence } from './mongodb-persistence'
import { holdIndexBuild } from './test/hold-index-build'

const configuration: MongodbConfiguration = {
  connection:
    process.env.MONGODB_URL ||
    'mongodb://localhost:27017/workflows?directConnection=true',
  databaseName: 'workflows'
}

const PRIMARY_INDEX_NAME = '"testworkflowstate_id_version_idx"'
const PROPERTY1_INDEX_NAME = '"testworkflowstate_property1_idx"'
const WORKFLOW_ID_INDEX_NAME = '"testworkflowstate_$workflowId_idx"'

const collectKeys = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(collectKeys)
  }
  if (value === null || typeof value !== 'object') {
    return []
  }
  return Object.entries(value).flatMap(([key, child]) => [
    key,
    ...collectKeys(child)
  ])
}

/**
 * Collects the names of the indexes in the winning plan of an explain result
 */
const collectIndexNames = (explain: Document): string[] => {
  const names: string[] = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit)
    } else if (node !== null && typeof node === 'object') {
      Object.entries(node).forEach(([key, child]) =>
        key === 'indexName' ? names.push(child as string) : visit(child)
      )
    }
  }
  visit(explain.queryPlanner.winningPlan)
  return names
}

const scheduledRoundTripDatabaseName = 'outgoing_round_trip'
const outboxDatabaseName = 'outbox_round_trip'
const inboxDatabaseName = 'inbox_round_trip'
const refusedMessagesDatabaseName = 'refused_messages'

describe('MongodbPersistence', () => {
  let sut: MongodbPersistence
  let client: MongoClient
  let database: Db
  let collection: Collection
  let bus: BusInstance

  beforeAll(async () => {
    client = new MongoClient(configuration.connection)
    client = await client.connect()
    database = client.db(configuration.databaseName) as Db
    collection = database.collection('testworkflowstate') as Collection
    sut = new MongodbPersistence(configuration)
    bus = Bus.configure()
      .withMessageTypes(messageTypes)
      .withLogger(() => Mock.ofType<Logger>().object)
      .withPersistence(sut)
      .withWorkflow(TestWorkflow)
      .withAutoProvision()
      .build()

    await bus.initialize()
    await bus.start()
  })

  afterAll(async () => {
    await client.db(configuration.databaseName).dropDatabase()
    await client.db(scheduledRoundTripDatabaseName).dropDatabase()
    await client.db(outboxDatabaseName).dropDatabase()
    await client.db(inboxDatabaseName).dropDatabase()
    await bus.dispose()
    await client.close()
  })

  describe('when the bus provisions at startup', () => {
    let indexes: Document[]

    beforeAll(async () => {
      indexes = await collection.listIndexes().toArray()
    })

    it('should create a workflow table', async () => {
      const count = await collection.countDocuments()
      expect(count).toEqual(0)
    })

    it('should index the id and version fields', () => {
      expect(indexes).toContainEqual(
        expect.objectContaining({
          name: PRIMARY_INDEX_NAME,
          key: { id: 1, version: 1 }
        })
      )
    })

    it('should index the mapped property at its stored path', () => {
      expect(indexes).toContainEqual(
        expect.objectContaining({
          name: PROPERTY1_INDEX_NAME,
          key: { 'data.property1': 1 }
        })
      )
    })
  })

  describe('when the inbox is provisioned', () => {
    let indexes: Document[]

    beforeAll(async () => {
      indexes = await database.collection('inbox').listIndexes().toArray()
    })

    it('should make each endpoint and message id unique', () => {
      expect(indexes).toContainEqual(
        expect.objectContaining({
          name: '"inbox_endpoint_messageId_idx"',
          key: { endpoint: 1, messageId: 1 },
          unique: true
        })
      )
    })

    it('should remove records once they are older than the inbox keeps them', () => {
      expect(indexes).toContainEqual(
        expect.objectContaining({
          name: '"inbox_processedAt_idx"',
          key: { processedAt: 1 },
          expireAfterSeconds: INBOX_RETENTION_MS / 1000
        })
      )
    })
  })

  describe('when querying by the fields that lookups filter on', () => {
    let primaryLookupIndexes: string[]
    let propertyLookupIndexes: string[]

    beforeAll(async () => {
      primaryLookupIndexes = collectIndexNames(
        await collection.find({ id: 'abc', version: 1 }).explain()
      )
      propertyLookupIndexes = collectIndexNames(
        await collection.find({ 'data.property1': 'abc' }).explain()
      )
    })

    it('should use the primary index for id and version lookups', () => {
      expect(primaryLookupIndexes).toContain(PRIMARY_INDEX_NAME)
    })

    it('should use the mapped property index for property lookups', () => {
      expect(propertyLookupIndexes).toContain(PROPERTY1_INDEX_NAME)
    })
  })

  describe('when claiming from many outgoing messages of both kinds', () => {
    const databaseName = 'workflows_claim_indexes'
    let explained: { sends: Document; replies: Document }

    beforeAll(async () => {
      await client.db(databaseName).dropDatabase()
      const claimClient = new MongoClient(configuration.connection, {
        monitorCommands: true
      })
      const commands: Document[] = []
      claimClient.on('commandStarted', ({ commandName, command }) => {
        if (commandName === 'findAndModify') {
          commands.push(command)
        }
      })
      const persistence = new MongodbPersistence(
        { ...configuration, databaseName },
        claimClient
      )
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      await persistence.provision({ workflows: [], dryRun: false })
      await client
        .db(databaseName)
        .collection<{ _id: string }>('outgoingmessages')
        .insertMany(
          ['send', 'publish', 'reply'].flatMap(kind =>
            Array.from({ length: 500 }, (_, i) => ({
              _id: `${kind}-${i}`,
              kind,
              message: {},
              attributes: {},
              headers: {},
              dueAt: new Date(i),
              availableAt: new Date(i),
              attempts: 0
            }))
          )
        )

      /**
       * Claims a message, and returns the plan MongoDB makes for the command it claimed it with
       */
      const explainClaim = async (replies: boolean): Promise<Document> => {
        commands.length = 0
        await persistence.claimDueOutgoingMessages({
          replies,
          limit: 1,
          leaseMs: 1_000,
          maxLeaseMs: 1_000
        })
        const { findAndModify, query, sort, update } = commands[0]
        return client.db(databaseName).command({
          explain: { findAndModify, query, sort, update },
          verbosity: 'queryPlanner'
        })
      }
      explained = {
        sends: await explainClaim(false),
        replies: await explainClaim(true)
      }
      await persistence.dispose()
    })

    afterAll(async () => client.db(databaseName).dropDatabase())

    it('should claim each kind through the index on kind', () => {
      const indexName = '"outgoingmessages_kind_availableAt_idx"'
      expect(new Set(collectIndexNames(explained.sends))).toEqual(
        new Set([indexName])
      )
      expect(collectIndexNames(explained.replies)).toEqual([indexName])
    })

    it('should not sort them in memory', () => {
      const stages = JSON.stringify([
        explained.sends.queryPlanner.winningPlan,
        explained.replies.queryPlanner.winningPlan
      ])
      expect(stages).not.toContain('"stage":"SORT"')
    })
  })

  describe('when the outgoing messages index is missing at startup', () => {
    const databaseName = 'workflows_without_kind_index'
    let error: unknown

    beforeAll(async () => {
      await client.db(databaseName).dropDatabase()
      const persistence = new MongodbPersistence({
        ...configuration,
        databaseName
      })
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      await persistence.provision({ workflows: [], dryRun: false })
      // As it was provisioned before replies were claimed separately
      const outgoingMessages = client
        .db(databaseName)
        .collection('outgoingmessages')
      await outgoingMessages.dropIndexes()
      await outgoingMessages.createIndex(
        { availableAt: 1 },
        { name: '"outgoingmessages_availableAt_idx"' }
      )
      error = await persistence
        .initialize({ workflows: [], verifyResources: true })
        .catch((e: unknown) => e)
      await persistence.provision({ workflows: [], dryRun: false })
      await persistence.initialize({ workflows: [], verifyResources: true })
      await persistence.dispose()
    })

    afterAll(async () => client.db(databaseName).dropDatabase())

    it('should fail naming it, until it is provisioned again', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(error).toMatchObject({
        missingResources: [
          `MongoDB index "outgoingmessages_kind_availableAt_idx" on ${databaseName}.outgoingmessages`
        ]
      })
    })
  })

  describe('when provisioning a workflow again', () => {
    const userIndexName = 'user_event_value_idx'
    let indexes: Document[]

    beforeAll(async () => {
      await collection.createIndex(
        { 'data.eventValue': 1 },
        { name: userIndexName }
      )

      await sut.provision({
        workflows: [
          {
            workflowStateType: TestWorkflowState,
            lookupFields: ['property1', '$workflowId']
          }
        ],
        dryRun: false
      })
      indexes = await collection.listIndexes().toArray()
    })

    it('should keep indexes it does not manage', () => {
      expect(indexes).toContainEqual(
        expect.objectContaining({
          name: userIndexName,
          key: { 'data.eventValue': 1 }
        })
      )
    })

    it('should index a $-prefixed mapped property at its encoded path', () => {
      expect(indexes).toContainEqual(
        expect.objectContaining({
          name: WORKFLOW_ID_INDEX_NAME,
          key: { 'data.%24workflowId': 1 }
        })
      )
    })
  })

  describe.each([
    ['characters that are stripped', '@acme/orders', 'acme/orders'],
    ['case', 'acme-orders', 'Acme-Orders']
  ])(
    'when the names of two workflow states differ only in %s',
    (_, firstName, secondName) => {
      class FirstState extends WorkflowState {
        readonly $name = firstName
        orderId!: string
      }
      class SecondState extends WorkflowState {
        readonly $name = secondName
        orderId!: string
      }
      const StartFirst = defineCommand('test/start-first')<{ id: string }>()
      const FinishFirst = defineCommand('test/finish-first')<{ id: string }>()
      const ChangeSecond = defineCommand('test/change-second')<{ id: string }>()
      const byOrderId = {
        lookup: ({ id }: { id: string }) => id,
        mapsTo: 'orderId'
      } as const

      const databaseName = 'workflows_shared_collection'
      const id = randomUUID()
      const logger = Mock.ofType<Logger>()
      const handled: string[] = []
      let sharedBus: BusInstance

      beforeAll(async () => {
        await client.db(databaseName).dropDatabase()
        const queue = new InMemoryQueue({ receiveTimeoutMs: 50 })
        sharedBus = Bus.configure()
          .withLogger(() => logger.object)
          .withTransport(queue)
          .withPersistence(
            new MongodbPersistence({ ...configuration, databaseName })
          )
          .withAutoProvision()
          .withWorkflow(
            defineWorkflow(FirstState)
              .startedBy(StartFirst, message => ({ orderId: message.id }))
              .when(FinishFirst, byOrderId, (_message, _state, ctx) => {
                handled.push('first')
                return ctx.complete()
              }),
            defineWorkflow(SecondState).when(ChangeSecond, byOrderId, () => {
              handled.push('second')
            })
          )
          .build()
        await sharedBus.initialize()
        await sharedBus.start()

        // The second workflow's message arrives while the first is running, and once it has completed
        for (const message of [
          StartFirst({ id }),
          ChangeSecond({ id }),
          FinishFirst({ id }),
          ChangeSecond({ id })
        ]) {
          await sharedBus.send(message)
          await queue.idle()
        }
      })

      afterAll(async () => {
        await sharedBus.dispose()
        await client.db(databaseName).dropDatabase()
      })

      it('should only pass the instance to the workflow that started it', () => {
        expect(handled).toEqual(['first'])
      })

      it('should warn that the other workflow has no instance, even a completed one', () => {
        logger.verify(
          l =>
            l.warn(
              'No workflow instance found for message. Ignoring.',
              It.isObjectWith({ messageName: ChangeSecond.NAME })
            ),
          Times.exactly(2)
        )
      })
    }
  )

  describe('when several processes provision the same workflow at once', () => {
    const databaseName = 'workflows_concurrent'
    // Longer than the 63 byte identifier limit that truncates postgres index names
    const longField = 'a'.repeat(100)
    let indexes: Document[]

    beforeAll(async () => {
      await client.db(databaseName).dropDatabase()
      const persistences = Array.from({ length: 5 }, () => {
        const persistence = new MongodbPersistence({
          ...configuration,
          databaseName
        })
        persistence.prepare({
          loggerFactory: () => Mock.ofType<Logger>().object
        })
        return persistence
      })
      try {
        await Promise.all(
          persistences.map(async p =>
            p.provision({
              workflows: [
                {
                  workflowStateType: TestWorkflowState,
                  lookupFields: ['property1', longField]
                }
              ],
              dryRun: false
            })
          )
        )
      } finally {
        await Promise.all(persistences.map(async p => p.dispose()))
      }
      indexes = await client
        .db(databaseName)
        .collection('testworkflowstate')
        .listIndexes()
        .toArray()
    })

    afterAll(async () => {
      await client.db(databaseName).dropDatabase()
    })

    it('should create every index once', () => {
      expect(indexes.map(index => index.name as string).sort()).toEqual(
        [
          '_id_',
          PRIMARY_INDEX_NAME,
          PROPERTY1_INDEX_NAME,
          `"testworkflowstate_${longField}_idx"`
        ].sort()
      )
    })
  })

  describe('when initializing before provisioning', () => {
    const databaseName = 'workflows_unprovisioned'
    let error: unknown

    beforeAll(async () => {
      await client.db(databaseName).dropDatabase()
      const persistence = new MongodbPersistence({
        ...configuration,
        databaseName
      })
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      try {
        error = await persistence
          .initialize({
            workflows: [
              {
                workflowStateType: TestWorkflowState,
                lookupFields: []
              }
            ],
            verifyResources: true
          })
          .catch((e: unknown) => e)
      } finally {
        await persistence.dispose()
      }
    })

    it('should fail naming each missing collection', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(error).toMatchObject({
        missingResources: [
          `MongoDB collection ${databaseName}.outgoingmessages`,
          `MongoDB collection ${databaseName}.inbox`,
          `MongoDB collection ${databaseName}.testworkflowstate`
        ]
      })
    })
  })

  describe('when the inbox index has its name but not its options', () => {
    const databaseName = 'workflows_inbox_options'
    let error: unknown

    beforeAll(async () => {
      await client.db(databaseName).dropDatabase()
      const persistence = new MongodbPersistence({
        ...configuration,
        databaseName
      })
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      try {
        await persistence.provision({ workflows: [], dryRun: false })
        // Made by hand without the TTL, so records would never be removed
        const inbox = client.db(databaseName).collection('inbox')
        await inbox.dropIndex('"inbox_processedAt_idx"')
        await inbox.createIndex(
          { processedAt: 1 },
          { name: '"inbox_processedAt_idx"' }
        )
        error = await persistence
          .initialize({ workflows: [], verifyResources: true })
          .catch((e: unknown) => e)
      } finally {
        await persistence.dispose()
        await client.db(databaseName).dropDatabase()
      }
    })

    it('should fail naming the index and the options it needs', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(error).toMatchObject({
        missingResources: [
          `MongoDB index "inbox_processedAt_idx" on ${databaseName}.inbox (expireAfterSeconds ${INBOX_RETENTION_MS / 1000})`
        ]
      })
    })
  })

  describe('when the unique inbox index is still being built', () => {
    const databaseName = 'workflows_inbox_building'
    let withOutbox: unknown
    let withoutOutbox: unknown
    let whileBuilding: string
    let afterwards: unknown

    beforeAll(async () => {
      await client.db(databaseName).dropDatabase()
      const persistence = new MongodbPersistence({
        ...configuration,
        databaseName
      })
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      const initialize = async (outbox: boolean): Promise<unknown> =>
        persistence
          .initialize({ workflows: [], verifyResources: true, outbox })
          .catch((e: unknown) => e)
      try {
        await persistence.provision({ workflows: [], dryRun: false })
        await persistence.initialize({
          workflows: [],
          verifyResources: true,
          outbox: true
        })
        const name = '"inbox_endpoint_messageId_idx"'
        await client.db(databaseName).collection('inbox').dropIndex(name)
        const finish = await holdIndexBuild(
          client,
          databaseName,
          'inbox',
          { endpoint: 1, messageId: 1 },
          { name, unique: true }
        )
        withOutbox = await initialize(true)
        withoutOutbox = await initialize(false)
        const provisioning = persistence
          .provision({ workflows: [], dryRun: false })
          .then(() => 'provisioned')
        whileBuilding = await Promise.race([
          provisioning,
          sleep(1_000).then(() => 'waiting')
        ])
        await finish()
        await provisioning
        afterwards = await initialize(true)
      } finally {
        await persistence.dispose()
        await client.db(databaseName).dropDatabase()
      }
    }, 60_000)

    it('should refuse to start a bus with an outbox, naming the index', () => {
      expect(withOutbox).toBeInstanceOf(ResourcesNotProvisioned)
      expect(withOutbox).toMatchObject({
        missingResources: [
          expect.stringMatching(
            /^MongoDB index "inbox_endpoint_messageId_idx" on workflows_inbox_building\.inbox \(unique\), which is still being built/
          )
        ]
      })
    })

    it('should start a bus that does not use the inbox', () => {
      expect(withoutOutbox).toBeUndefined()
    })

    it('should wait for it when provisioning', () => {
      expect(whileBuilding).toEqual('waiting')
    })

    it('should start once it is built', () => {
      expect(afterwards).toBeUndefined()
    })
  })

  describe('when its client reads from secondaries', () => {
    const databaseName = 'workflows_secondary_reads'
    const readPreferences: unknown[] = []

    beforeAll(async () => {
      const secondaryClient = new MongoClient(configuration.connection, {
        readPreference: 'secondary',
        monitorCommands: true
      })
      const persistence = new MongodbPersistence(
        { ...configuration, databaseName },
        secondaryClient
      )
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      await persistence.provision({ workflows: [], dryRun: false })
      secondaryClient.on('commandStarted', ({ commandName, command }) => {
        if (commandName === 'find') {
          readPreferences.push(command.$readPreference)
        }
      })
      await persistence.initialize({
        workflows: [],
        verifyResources: true,
        outbox: true
      })
      await persistence.dispose()
      await client.db(databaseName).dropDatabase()
    })

    it('should ask the primary whether an index is built, as a secondary can be behind', () => {
      expect(readPreferences).toEqual([{ mode: 'primaryPreferred' }])
    })
  })

  describe('when a dry run is provisioned', () => {
    const databaseName = 'workflows_dry_run'
    let plan: ProvisioningPlan
    let collectionNames: string[]

    beforeAll(async () => {
      const persistence = new MongodbPersistence({
        ...configuration,
        databaseName
      })
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      plan = await persistence.provision({
        workflows: [
          {
            workflowStateType: TestWorkflowState,
            lookupFields: ['property1']
          }
        ],
        dryRun: true
      })
      await persistence.dispose()
      collectionNames = (
        await client.db(databaseName).listCollections().toArray()
      ).map(({ name }) => name)
    })

    it('should plan the collections and indexes', () => {
      expect(plan.resources.map(({ type, name }) => `${type} ${name}`)).toEqual(
        [
          `mongodb-collection ${databaseName}.outgoingmessages`,
          'mongodb-index "outgoingmessages_kind_availableAt_idx"',
          `mongodb-collection ${databaseName}.inbox`,
          'mongodb-index "inbox_endpoint_messageId_idx"',
          'mongodb-index "inbox_processedAt_idx"',
          `mongodb-collection ${databaseName}.testworkflowstate`,
          `mongodb-index ${PRIMARY_INDEX_NAME}`,
          `mongodb-index ${PROPERTY1_INDEX_NAME}`
        ]
      )
    })

    it('should return the privileges it needs at runtime', () => {
      expect(plan.runtimePermissions).toEqual({
        format: 'mongodb-privileges',
        document: [
          {
            resource: { db: databaseName, collection: '' },
            actions: ['listCollections']
          },
          {
            resource: { db: databaseName, collection: 'outgoingmessages' },
            actions: ['find', 'insert', 'update', 'remove', 'listIndexes']
          },
          {
            resource: { db: databaseName, collection: 'inbox' },
            actions: ['find', 'insert', 'update', 'remove', 'listIndexes']
          },
          {
            resource: { db: databaseName, collection: 'testworkflowstate' },
            actions: ['find', 'insert', 'update', 'listIndexes']
          }
        ]
      })
    })

    it('should create nothing', () => {
      expect(collectionNames).toEqual([])
    })
  })

  describe('when saving new workflow state', () => {
    const workflowState = new TestWorkflowState()
    workflowState.$workflowId = randomUUID()
    workflowState.$status = WorkflowStatus.Running
    workflowState.$version = 0
    workflowState.eventValue = 'abc'
    workflowState.property1 = 'something'

    beforeAll(async () => {
      await sut.saveWorkflowState(workflowState)
    })

    it('should add the row into the table', async () => {
      const result = await collection.find().toArray()
      expect(result.length).toEqual(1)
      expect(result[0]).toMatchObject({
        id: workflowState.$workflowId,
        version: 1,
        data: {
          '%24workflowId': workflowState.$workflowId,
          '%24status': WorkflowStatus.Running,
          '%24version': 1,
          '%24name': 'TestWorkflowState',
          eventValue: 'abc',
          property1: 'something'
        }
      })
    })

    describe('when getting the workflow state by property', () => {
      const testCommand = new TestCommand(workflowState.property1)
      let dataV1: TestWorkflowState

      it('should retrieve the item', async () => {
        const results = await sut.getWorkflowState({
          workflowStateType: TestWorkflowState,
          field: 'property1',
          value: testCommand.property1!,
          includeCompleted: false
        })
        expect(results).toHaveLength(1)
        dataV1 = results[0]
        expect(dataV1).toMatchObject({ ...workflowState, $version: 1 })
      })

      describe('when updating the workflow state', () => {
        let updates: TestWorkflowState
        let dataV2: TestWorkflowState

        beforeAll(async () => {
          updates = {
            ...dataV1,
            eventValue: 'something else'
          }
          await sut.saveWorkflowState(updates)

          const results = await sut.getWorkflowState({
            workflowStateType: TestWorkflowState,
            field: 'property1',
            value: testCommand.property1!,
            includeCompleted: false
          })
          dataV2 = results[0]
        })

        it('should return the updates', () => {
          expect(dataV2).toMatchObject({
            ...updates,
            $version: 2
          })
        })
      })
      describe('when updating the workflow state with invalid version', () => {
        let updates: TestWorkflowState
        let error: Error

        beforeAll(async () => {
          updates = {
            ...dataV1,
            eventValue: 'something else'
          }
          try {
            await sut.saveWorkflowState(updates)
          } catch (err) {
            error = err as Error
          }
        })

        it('should throw WorkflowStateVersionConflict', async () => {
          expect(error).toBeInstanceOf(WorkflowStateVersionConflict)
        })
      })
    })
  })

  describe('when two open transactions save the same workflow state', () => {
    let error: unknown

    beforeAll(async () => {
      const workflowState = Object.assign(new TestWorkflowState(), {
        $workflowId: randomUUID(),
        $status: WorkflowStatus.Running,
        $version: 0,
        property1: randomUUID()
      })
      await sut.saveWorkflowState(workflowState)
      const read = { ...workflowState, $version: 1 }
      const first = await sut.beginTransaction()
      const second = await sut.beginTransaction()
      await first.saveWorkflowState(read)
      error = await second.saveWorkflowState(read).catch((e: unknown) => e)
      await second.rollback()
      await first.commit()
    })

    it("should throw WorkflowStateVersionConflict, whose cause is the driver's error with its labels", () => {
      expect(error).toBeInstanceOf(WorkflowStateVersionConflict)
      const { cause } = error as { cause: MongoServerError }
      expect(cause).toBeInstanceOf(MongoServerError)
      expect(
        cause.hasErrorLabel(MongoErrorLabel.TransientTransactionError)
      ).toEqual(true)
    })
  })

  describe('when getting the state of a completed workflow', () => {
    const workflowState = Object.assign(new TestWorkflowState(), {
      $workflowId: randomUUID(),
      $status: WorkflowStatus.Complete,
      $version: 0,
      property1: randomUUID()
    })
    const testCommand = new TestCommand(workflowState.property1)
    let runningOnly: TestWorkflowState[]
    let includingCompleted: TestWorkflowState[]

    beforeAll(async () => {
      await sut.saveWorkflowState(workflowState)
      runningOnly = await sut.getWorkflowState({
        workflowStateType: TestWorkflowState,
        field: 'property1',
        value: testCommand.property1!,
        includeCompleted: false
      })
      includingCompleted = await sut.getWorkflowState({
        workflowStateType: TestWorkflowState,
        field: 'property1',
        value: testCommand.property1!,
        includeCompleted: true
      })
    })

    it('should not find it without includeCompleted', () => {
      expect(runningOnly).toHaveLength(0)
    })

    it('should find it with includeCompleted', () => {
      expect(includingCompleted).toHaveLength(1)
      expect(includingCompleted[0]).toMatchObject({
        $workflowId: workflowState.$workflowId,
        $status: WorkflowStatus.Complete
      })
    })
  })

  describe('when MongoDB refuses to store an outgoing message', () => {
    const value = `recognisable-${randomUUID()}`
    const persistence = new MongodbPersistence({
      ...configuration,
      databaseName: refusedMessagesDatabaseName
    })
    let error: unknown

    beforeAll(async () => {
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      await persistence.provision({ workflows: [], dryRun: false })
      // As a collection that has a validator of its own would
      await client.db(refusedMessagesDatabaseName).command({
        collMod: 'outgoingmessages',
        validator: { neverSet: { $exists: true } }
      })
      try {
        await persistence.storeOutgoingMessages([
          {
            id: randomUUID(),
            kind: 'send',
            message: new TestCommand(value),
            attributes: {
              attributes: { value },
              stickyAttributes: { value }
            },
            headers: {},
            dueAt: new Date()
          }
        ])
      } catch (caught) {
        error = caught
      }
    })

    afterAll(async () => {
      await client.db(refusedMessagesDatabaseName).dropDatabase()
      await persistence.dispose()
    })

    it('should throw the error of MongoDB', () => {
      expect(error).toMatchObject({ message: 'Document failed validation' })
    })

    it('should not have the message in the error, which is logged', () => {
      expect(JSON.stringify(serializeError(error))).not.toContain(value)
      expect(inspect(error, { depth: null })).not.toContain(value)
    })
  })

  describe('when saving workflow state with keys that repeat $ or __', () => {
    const workflowState = Object.assign(new TestWorkflowState(), {
      $workflowId: randomUUID(),
      $status: WorkflowStatus.Running,
      $version: 0,
      property1: randomUUID(),
      $repeated$dollars: 'a',
      repeated__under__scores: 'b'
    })
    let result: Record<string, unknown>

    beforeAll(async () => {
      await sut.saveWorkflowState(workflowState)
      const results = await sut.getWorkflowState({
        workflowStateType: TestWorkflowState,
        field: 'property1',
        value: workflowState.property1,
        includeCompleted: false
      })
      result = { ...results[0] }
    })

    it('should read a key with repeated $ back unchanged', () => {
      expect(result.$repeated$dollars).toEqual('a')
    })

    it('should read a key with repeated __ back unchanged', () => {
      expect(result.repeated__under__scores).toEqual('b')
    })
  })

  describe('when saving workflow state with keys mongodb cannot store as-is', () => {
    const trickyKeys = {
      $a: 1,
      a$b: 2,
      'a.b': 3,
      '%24': 4,
      a__b: 5,
      '%': 6,
      $$: 7
    }
    const workflowState = Object.assign(new TestWorkflowState(), {
      $workflowId: randomUUID(),
      $status: WorkflowStatus.Running,
      $version: 0,
      property1: randomUUID(),
      ...trickyKeys,
      nested: { ...trickyKeys, $deeper: [{ ...trickyKeys }] }
    })
    let storedKeys: string[]
    let results: TestWorkflowState[]

    beforeAll(async () => {
      await sut.saveWorkflowState(workflowState)
      const document = await collection.findOne({
        id: workflowState.$workflowId
      })
      storedKeys = collectKeys(document!.data)
      results = await sut.getWorkflowState({
        workflowStateType: TestWorkflowState,
        field: '$workflowId',
        value: workflowState.$workflowId,
        includeCompleted: false
      })
    })

    it('should store every key without $ or .', () => {
      expect(storedKeys.filter(key => /[$.]/.test(key))).toEqual([])
    })

    it('should find the state by an encoded mapped property', () => {
      expect(results).toHaveLength(1)
    })

    it('should read every key back unchanged', () => {
      expect({ ...results[0] }).toEqual({ ...workflowState, $version: 1 })
    })
  })

  workflowStateRoundTripTests(new MongodbPersistence(configuration))

  // On a database of its own, so the bus this file starts doesn't send the suite's scheduled messages
  scheduledMessageRoundTripTests(
    new MongodbPersistence({
      ...configuration,
      databaseName: scheduledRoundTripDatabaseName
    })
  )

  outboxTests(
    new MongodbPersistence({
      ...configuration,
      databaseName: outboxDatabaseName
    })
  )

  inboxTests(
    new MongodbPersistence({
      ...configuration,
      databaseName: inboxDatabaseName
    })
  )
})
