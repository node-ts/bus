import {
  ClaimOutgoingMessagesOptions,
  closeOrDestroy,
  ConnectionHealth,
  DisposeOptions,
  INBOX_RETENTION_MS,
  InsertWorkflowStateOptions,
  Logger,
  OutgoingMessage,
  OutgoingMessageClaim,
  OutgoingMessageRefusal,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery,
  PersistedWorkflow,
  Persistence,
  PersistenceDependencies,
  PersistenceInitializationOptions,
  PersistenceProvisionOptions,
  PersistenceTransaction,
  ProvisionedResource,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  sleep,
  WorkflowKeyConflict,
  WorkflowKeyHeld,
  WorkflowKeysDuplicated,
  WorkflowState,
  WorkflowStateNameReserved,
  WorkflowStateQuery,
  WorkflowStateVersionConflict,
  WorkflowStatus
} from '@node-ts/bus-core'
import {
  AnyBulkWriteOperation,
  ClientSession,
  Collection,
  Db,
  Document,
  Filter,
  IndexDescription,
  MongoBulkWriteError,
  MongoClient
} from 'mongodb'
import { isDeepStrictEqual } from 'node:util'
import {
  hasDriverErrorCode,
  isUnconfirmedWrite,
  writeRefusalOf
} from './driver-error'
import { ReplicaSetRequired } from './error'
import { decodeKeys, encodeKey, encodeKeys } from './key-encoding'
import { MongodbConfiguration } from './mongodb-configuration'
import {
  deleteParkedMessages,
  findParkedMessages,
  recordRefusals,
  replayParkedMessages
} from './mongodb-parked-messages'
import {
  MongodbPersistenceTransaction,
  TRANSACTION_OPTIONS
} from './mongodb-persistence-transaction'
import { OutgoingMessageDocument } from './outgoing-message-document'
import { PrimaryState } from './primary-state'

/**
 * The name of the field that stores workflow state as JSON in the database row.
 */
const WORKFLOW_DATA_FIELD_NAME = 'data'

/**
 * The name of the field that holds the key of an instance that was started by one. Documents saved without a key don't have
 * it.
 */
const KEY_FIELD_NAME = 'key'

/**
 * The collection that stores messages sent with `deliverAfter` or `deliverAt`
 */
const OUTGOING_MESSAGES_COLLECTION_NAME = 'outgoingmessages'

/**
 * The collection that records the messages each endpoint has handled with `withOutbox()`
 */
const INBOX_COLLECTION_NAME = 'inbox'

/**
 * An index this persistence creates on a collection
 */
interface MongodbIndex {
  name: string
  keys: { [field: string]: 1 }
  options?: Pick<IndexDescription, 'unique' | 'expireAfterSeconds'> & {
    partialFilterExpression?: { [field: string]: { $exists: true } }
  }
}

/**
 * A collection this persistence stores documents in, with the indexes it creates on it
 */
interface MongodbCollection {
  name: string
  /**
   * What the collection stores
   */
  stores:
    'outgoing messages' | 'inbox records of handled messages' | 'workflow state'
  indexes: MongodbIndex[]
}

/**
 * A document of the inbox collection: a message an endpoint has handled
 */
interface InboxDocument {
  endpoint: string
  messageId: string
  /**
   * When the database recorded it. A TTL index removes it once it's older than the inbox keeps records.
   */
  processedAt: Date
}

/**
 * How long the driver still gets to close its client once the time to wait for it is up
 */
const CLOSE_GRACE_MS = 500

/**
 * Closes the connections of a client whose `close()` waits for a server that doesn't answer. Nothing in the driver's API does
 * that, and it waits for a minute or more, which would keep the process running. MongoDB aborts the transactions it's left
 * with itself, after a minute by default.
 *
 * It can't close a connection that the driver is still making, which ends by itself after `connectTimeoutMS`.
 */
const destroyConnections = (client: MongoClient): void => {
  const { topology } = client as unknown as {
    topology?: {
      closeCheckedOutConnections?: () => void
      close?: () => void
    }
  }
  topology?.closeCheckedOutConnections?.()
  topology?.close?.()
}

/**
 * Stores workflow state, and messages sent with `deliverAfter` or `deliverAt`, in MongoDB.
 *
 * It supports `withOutbox()`, which needs MongoDB to run as a replica set or a sharded cluster: each message is handled
 * in a transaction in a `ClientSession`, which handlers can write their own data in with `mongoSession(ctx)`.
 */
export class MongodbPersistence implements Persistence {
  /**
   * What it stores is kept in MongoDB, so it survives a restart
   */
  readonly durable = true
  private logger: Logger
  private database: Db
  private readonly primary: PrimaryState
  constructor(
    private readonly configuration: MongodbConfiguration,
    private client: MongoClient = new MongoClient(configuration.connection)
  ) {
    this.primary = new PrimaryState(client)
  }

  prepare(dependencies: PersistenceDependencies): void {
    this.logger = dependencies.loggerFactory(
      '@node-ts/bus-mongodb:mongodb-persistence'
    )
  }

  /**
   * Says whether the driver knows a server that can be written to. It notices at once when MongoDB closes its connections,
   * and after about half a minute when MongoDB stops answering.
   * @returns the state of the connection
   */
  connectionHealth(): ConnectionHealth {
    return this.primary.health
  }

  /**
   * Connects, and checks, unless `verifyResources` is off, that the outgoing messages and inbox collections and the
   * collection of each workflow exist with their indexes, with `listCollections` and `listIndexes`. It creates
   * nothing. When the bus is configured with `withOutbox()`, it also checks the deployment can run transactions.
   * @param options the workflows of the bus, whether to check their collections exist, and whether the bus has an
   * outbox
   * @throws WorkflowStateNameReserved if a workflow state would be stored in a collection the bus uses itself
   * @throws ReplicaSetRequired if the bus is configured with `withOutbox()` or `withSchedule()` and the server is standalone
   * @throws ResourcesNotProvisioned if a collection or an index doesn't exist, or a unique index that the bus relies on is
   * still being built: the one on a workflow's keys, or with an outbox, the inbox's
   */
  async initialize(options: PersistenceInitializationOptions): Promise<void> {
    this.logger.info('Initializing mongodb persistence...')
    const collections = resolveCollections(
      options.workflows,
      this.configuration.databaseName
    )
    await this.connect()
    if (options.outbox) {
      await this.assertTransactionsSupported()
    }
    if (options.verifyResources) {
      const missingResources = await this.findMissingResources(
        collections,
        options.outbox ?? false
      )
      if (missingResources.length) {
        throw new ResourcesNotProvisioned(
          'MongodbPersistence',
          missingResources
        )
      }
    }
    this.logger.info('Mongodb persistence initialized')
  }

  /**
   * Creates the outgoing messages collection with an index on the kind of each message and when it's next available,
   * the inbox
   * collection that records the messages each endpoint has handled with `withOutbox()`, with a unique index on the
   * endpoint and message id and a TTL index that removes records after the inbox's retention, and for each workflow
   * state a collection with an `{ id, version }` index and an index on each field its messages look it up by. That of a
   * workflow whose `startedBy` has a mapping also gets a unique index on the keys of its instances. What exists is left as
   * it is, and no index is ever dropped.
   *
   * It needs the `createCollection`, `createIndex` and `listCollections` actions on the database.
   * @param options the workflows of the bus, and whether it's a dry run
   * @returns the collections and indexes, and the privileges the persistence needs at runtime
   * @throws WorkflowKeysDuplicated if the index on a workflow's keys can't be made because instances have the same key
   * already
   * @throws WorkflowStateNameReserved if a workflow state would be stored in a collection the bus uses itself
   */
  async provision(
    options: PersistenceProvisionOptions
  ): Promise<ProvisioningPlan> {
    const { databaseName } = this.configuration
    const collections = resolveCollections(options.workflows, databaseName)
    const plan: ProvisioningPlan = {
      adapter: 'MongodbPersistence',
      resources: collections.flatMap(({ name, stores, indexes }) => [
        {
          type: 'mongodb-collection',
          name: `${databaseName}.${name}`,
          properties: { stores }
        },
        ...indexes.map((index): ProvisionedResource => ({
          type: 'mongodb-index',
          name: index.name,
          properties: {
            collection: `${databaseName}.${name}`,
            keys: index.keys as { [field: string]: number },
            ...index.options
          }
        }))
      ]),
      runtimePermissions: {
        format: 'mongodb-privileges',
        document: [
          {
            resource: { db: databaseName, collection: '' },
            actions: ['listCollections']
          },
          ...collections.map(({ name, stores }) => ({
            resource: { db: databaseName, collection: name },
            actions:
              stores === 'workflow state'
                ? ['find', 'insert', 'update', 'listIndexes']
                : ['find', 'insert', 'update', 'remove', 'listIndexes']
          }))
        ]
      }
    }
    if (options.dryRun) {
      return plan
    }

    this.logger.info('Provisioning mongodb persistence', {
      resources: plan.resources.length
    })
    await this.connect()
    for (const { name, indexes } of collections) {
      await this.ensureCollectionExists(name)
      await this.ensureIndexesExist(name, indexes)
    }
    return plan
  }

  /**
   * Closes the client, which rejects the operations that are waiting for an answer
   * @param options once its signal is aborted, it doesn't wait for the client to tell the server that its sessions ended. If
   * MongoDB doesn't answer, a connection that the driver is still making then keeps the process running for up to its
   * `connectTimeoutMS`, 30 seconds by default.
   */
  async dispose(options?: DisposeOptions): Promise<void> {
    this.logger.info('Disposing Mongodb persistence...')
    await closeOrDestroy(
      async () => this.client.close(),
      () => {
        // Leaves time for the driver to abort the transactions of handlers that aren't waited for
        setTimeout(() => destroyConnections(this.client), CLOSE_GRACE_MS)
      },
      options?.signal
    )
    this.logger.info('Mongodb persistence disposed')
  }

  async getWorkflowState<TWorkflowState extends WorkflowState>(
    query: WorkflowStateQuery<TWorkflowState>
  ): Promise<TWorkflowState[]> {
    return this.queryWorkflowState(undefined, query)
  }

  async saveWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType
  ): Promise<void> {
    await this.writeWorkflowState(undefined, workflowState)
  }

  async insertWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType,
    options: InsertWorkflowStateOptions
  ): Promise<void> {
    await this.writeNewWorkflowState(undefined, workflowState, options)
  }

  async storeOutgoingMessages(
    outgoingMessages: OutgoingMessage[]
  ): Promise<string[]> {
    return this.insertOutgoingMessages(undefined, outgoingMessages)
  }

  /**
   * Claims due messages, comparing times with the database's clock unless `now` is given
   */
  async claimDueOutgoingMessages({
    limit,
    leaseMs,
    maxLeaseMs,
    replies,
    now
  }: ClaimOutgoingMessagesOptions): Promise<OutgoingMessage[]> {
    const claimAt = now ?? (await this.databaseTime())
    const claimed: OutgoingMessage[] = []
    // Each findOneAndUpdate claims one message atomically, so concurrent claims never return the same one
    while (claimed.length < limit) {
      const result = await this.outgoingMessages().findOneAndUpdate(
        {
          // Each kind is a range of the { kind, availableAt } index, so messages of the other kind are never read
          kind: replies ? 'reply' : { $in: ['send', 'publish'] },
          availableAt: { $lte: claimAt }
        },
        // A pipeline update, so the lease can grow with the attempts it has just counted
        [
          { $set: { attempts: { $add: ['$attempts', 1] } } },
          {
            $set: {
              availableAt: {
                $add: [
                  claimAt,
                  { $min: [{ $multiply: ['$attempts', leaseMs] }, maxLeaseMs] }
                ]
              }
            }
          }
        ],
        {
          sort: { availableAt: 1 },
          returnDocument: 'after',
          includeResultMetadata: true
        }
      )
      const document = result?.value
      if (!document) {
        break
      }
      claimed.push({
        id: document._id,
        kind: document.kind,
        ...(document.destination === undefined
          ? {}
          : { destination: document.destination }),
        message: decodeKeys(document.message),
        attributes: decodeKeys(
          document.attributes
        ) as OutgoingMessage['attributes'],
        headers: decodeKeys(document.headers) as OutgoingMessage['headers'],
        dueAt: document.dueAt,
        attempts: document.attempts
      })
    }
    if (claimed.length > 0) {
      this.logger.debug('Claimed due outgoing messages', {
        numMessages: claimed.length
      })
    }
    return claimed.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
  }

  async deleteOutgoingMessages(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return
    }
    this.logger.debug('Deleting outgoing messages', { numMessages: ids.length })
    await this.outgoingMessages().deleteMany({ _id: { $in: ids } })
  }

  async releaseOutgoingMessages(claims: OutgoingMessageClaim[]): Promise<void> {
    if (claims.length === 0) {
      return
    }
    this.logger.debug('Releasing outgoing messages', {
      numMessages: claims.length
    })
    // It was due when it was claimed, so its due time makes it claimable straight away, whatever the clock says.
    // Matching the attempts leaves a message alone if another process has claimed it since.
    await this.outgoingMessages().bulkWrite(
      claims.map(({ id, attempts }) => ({
        updateOne: {
          filter: { _id: { $eq: id }, attempts },
          update: [
            {
              $set: {
                availableAt: '$dueAt',
                attempts: { $max: [{ $subtract: ['$attempts', 1] }, 0] }
              }
            }
          ]
        }
      })),
      { ordered: false }
    )
  }

  async recordRefusedOutgoingMessages(
    refusals: OutgoingMessageRefusal[],
    parkAfterRefusals: number
  ): Promise<string[]> {
    return recordRefusals(this.outgoingMessages(), refusals, parkAfterRefusals)
  }

  /**
   * Reads parked messages. Like replaying and removing them, it can be called without `initialize()`.
   */
  async listParkedOutgoingMessages(
    query: ParkedOutgoingMessagesQuery
  ): Promise<ParkedOutgoingMessage[]> {
    await this.connect()
    return findParkedMessages(this.outgoingMessages(), query)
  }

  async replayParkedOutgoingMessages(ids: string[]): Promise<string[]> {
    await this.connect()
    return replayParkedMessages(this.outgoingMessages(), ids)
  }

  async removeParkedOutgoingMessages(ids: string[]): Promise<string[]> {
    await this.connect()
    return deleteParkedMessages(this.outgoingMessages(), ids)
  }

  /**
   * Removes up to `limit` inbox records made before a time, comparing it with when the database recorded them. The
   * inbox collection's TTL index removes records once they're older than the inbox keeps them, so this usually finds
   * none: it only catches records the TTL monitor, which runs about once a minute, hasn't removed yet.
   */
  async removeIncomingMessagesBefore(
    before: Date,
    limit: number
  ): Promise<number> {
    // One batch through the processedAt index, so each delete is short. A missing collection finds nothing.
    const ids = (
      await this.inbox()
        .find(
          { processedAt: { $lt: before } },
          { projection: { _id: 1 }, limit }
        )
        .toArray()
    ).map(({ _id }) => _id)
    if (ids.length === 0) {
      return 0
    }
    const { deletedCount } = await this.inbox().deleteMany({
      _id: { $in: ids },
      processedAt: { $lt: before }
    })
    this.logger.debug('Removed old inbox records', {
      numRecords: deletedCount
    })
    return deletedCount
  }

  /**
   * Starts a session of the client and a transaction in it, which reads one snapshot and is committed with majority
   * write concern, and starts it on the server with a cheap read, so the handlers of a message can use the session at
   * once. Handlers use the session with `mongoSession(ctx)`. MongoDB only runs transactions on a replica set or a
   * sharded cluster, which `initialize()` checks when the bus is configured with `withOutbox()`.
   * @returns the transaction
   */
  async beginTransaction(): Promise<PersistenceTransaction> {
    const session = this.client.startSession()
    session.startTransaction(TRANSACTION_OPTIONS)
    const transaction = new MongodbPersistenceTransaction(
      session,
      this.logger,
      {
        start: async () => {
          await this.inbox()
            .find({}, { session, projection: { _id: 1 }, limit: 1 })
            .toArray()
        },
        getWorkflowState: async query =>
          this.queryWorkflowState(session, query),
        saveWorkflowState: async workflowState =>
          this.writeWorkflowState(session, workflowState),
        insertWorkflowState: async (workflowState, options) =>
          this.writeNewWorkflowState(session, workflowState, options),
        storeOutgoingMessages: async outgoingMessages =>
          this.insertOutgoingMessages(session, outgoingMessages),
        recordIncomingMessage: async (endpoint, messageId) =>
          this.insertIncomingMessage(session, endpoint, messageId)
      }
    )
    try {
      // Before any handler gets the session, since operations sent alongside the one that starts it fail
      await transaction.start()
    } catch (error) {
      await transaction.rollback()
      throw error
    }
    this.logger.debug('Began transaction')
    return transaction
  }

  private async queryWorkflowState<TWorkflowState extends WorkflowState>(
    session: ClientSession | undefined,
    {
      workflowStateType,
      field,
      value,
      includeCompleted
    }: WorkflowStateQuery<TWorkflowState>
  ): Promise<TWorkflowState[]> {
    this.logger.debug('Getting workflow state', {
      workflowStateName: workflowStateType.name
    })
    const workflowStateName = new workflowStateType().$name
    const tableName = resolveQualifiedTableName(workflowStateName)
    const collection = this.database.collection(tableName)
    const findObject: Filter<Document> = {
      [resolveWorkflowStateFieldPath(field)]: { $eq: value },
      // States whose $names only differ in case or removed characters share a collection
      [resolveWorkflowStateFieldPath('$name')]: { $eq: workflowStateName }
    }
    if (!includeCompleted) {
      findObject[resolveWorkflowStateFieldPath('$status')] = 'running'
    }
    this.logger.debug('Querying workflow state', {
      collection: tableName,
      field
    })
    const documents = await collection.find(findObject, { session }).toArray()

    this.logger.debug('Got workflow state', {
      resultsCount: documents?.length
    })

    const rows = documents.map(x => x[WORKFLOW_DATA_FIELD_NAME])
    // The bus restores the classes of the state with its own serializer and message types
    return (
      rows
        .filter(row => row !== undefined)
        .map(row => decodeKeys(row) as TWorkflowState)
        // MongoDB also finds a field that holds an array with the value in it
        .filter(workflowState => workflowState[field] === value)
    )
  }

  private async writeWorkflowState<WorkflowStateType extends WorkflowState>(
    session: ClientSession | undefined,
    workflowState: WorkflowStateType
  ): Promise<void> {
    this.logger.debug('Saving workflow state', {
      workflowStateName: workflowState.$name,
      id: workflowState.$workflowId
    })
    const collectionName = resolveQualifiedTableName(workflowState.$name)

    const oldVersion = workflowState.$version
    const newVersion = oldVersion + 1

    const plainWorkflowState = encodeKeys({
      ...workflowState,
      $version: newVersion
    })

    await this.upsertWorkflowState(
      session,
      collectionName,
      workflowState,
      plainWorkflowState,
      newVersion
    )
  }

  /**
   * Inserts a workflow state under its key. MongoDB doesn't wait for a transaction that holds the key, but fails, which
   * also aborts a transaction that this is in. So a completed state's key is freed before the insert rather than after it
   * has failed.
   * @throws WorkflowKeyConflict if another state has the key
   * @throws WorkflowKeyHeld if a transaction that doesn't end soon does
   */
  private async writeNewWorkflowState(
    session: ClientSession | undefined,
    workflowState: WorkflowState,
    { key, replaceCompleted }: InsertWorkflowStateOptions
  ): Promise<void> {
    const { $name, $workflowId, $version } = workflowState
    this.logger.debug('Inserting new workflow state with a key', {
      workflowStateName: $name,
      id: $workflowId
    })
    const collection = this.database.collection(
      resolveQualifiedTableName($name)
    )
    const newVersion = $version + 1
    try {
      if (replaceCompleted) {
        await collection.updateOne(
          {
            [KEY_FIELD_NAME]: { $eq: key },
            [resolveWorkflowStateFieldPath('$status')]: WorkflowStatus.Complete
          },
          { $unset: { [KEY_FIELD_NAME]: '' } },
          // Without a session, the limit would also end the wait for a majority, which the insert waits for anyway
          session
            ? { session }
            : { maxTimeMS: HELD_KEY_MAX_TIME_MS, writeConcern: { w: 1 } }
        )
      }
      await collection.insertOne(
        {
          id: $workflowId,
          version: newVersion,
          [KEY_FIELD_NAME]: key,
          [WORKFLOW_DATA_FIELD_NAME]: encodeKeys({
            ...workflowState,
            $version: newVersion
          })
        },
        session ? { session } : { maxTimeMS: HELD_KEY_MAX_TIME_MS }
      )
    } catch (error) {
      if (
        !session &&
        (await this.confirmInsert(collection, $workflowId, newVersion, error))
      ) {
        return
      }
      if (isWriteConflict(error)) {
        // Kept as the cause, for the label that says the transaction can be run again
        throw (await this.isKeyCommitted(collection, key, replaceCompleted))
          ? new WorkflowKeyConflict($name, $workflowId, error)
          : new WorkflowKeyHeld($name, $workflowId, error)
      }
      if (!session && isWriteTimedOut(error)) {
        // Without the error, since that of a sharded cluster can quote the insert
        throw new WorkflowKeyHeld($name, $workflowId)
      }
      // Its message quotes the key
      throw isDuplicateWorkflowKey(error)
        ? new WorkflowKeyConflict($name, $workflowId)
        : error
    }
  }

  /**
   * Checks whether an insert that failed was made all the same, and if so, waits until it's confirmed. The limit on how long
   * an insert waits for a held key also ends its wait for the write concern, by default a majority, when the state is saved
   * already. If the start failed then, it would find its own instance when it's tried again, and never send its messages.
   *
   * The wait itself has no limit, as that of any other write. If it's cut short, such as because the primary steps down, it
   * waits again, for up to `CONFIRM_RETRY_LIMIT_MS`. The next primary may not have the state.
   * @returns whether the state is saved. If not, the error says why.
   * @throws the driver's error if it can't be confirmed
   */
  private async confirmInsert(
    collection: Collection,
    id: string,
    version: number,
    error: unknown
  ): Promise<boolean> {
    const mayBeSaved =
      isUnconfirmedWrite(error) ||
      // The router of a sharded cluster can run out of time before it hears that the shard has saved it
      (isWriteTimedOut(error) &&
        (await collection.findOne({ id }, { projection: { _id: 1 } })))
    if (!mayBeSaved) {
      return false
    }
    const deadline = Date.now() + CONFIRM_RETRY_LIMIT_MS
    for (;;) {
      try {
        // It changes nothing, whatever other messages have done to the state since, but MongoDB waits for all writes before
        // it
        const { matchedCount } = await collection.updateOne(
          { id },
          { $setOnInsert: { version } }
        )
        return matchedCount === 1
      } catch (waitError) {
        if (!isUnconfirmedWrite(waitError) || Date.now() >= deadline) {
          throw waitError
        }
      }
      await sleep(CONFIRM_RETRY_DELAY_MS)
    }
  }

  /**
   * Whether the transaction that a start's key conflicted with is committed, which it waits for a little. The bus tries a
   * start again at once if it is, and otherwise later, without counting an attempt.
   * @param replaceCompleted whether a completed state that has the key doesn't count, since the start would replace it
   */
  private async isKeyCommitted(
    collection: Collection,
    key: string,
    replaceCompleted: boolean
  ): Promise<boolean> {
    const holder: Filter<Document> = {
      [KEY_FIELD_NAME]: { $eq: key },
      ...(replaceCompleted
        ? {
            [resolveWorkflowStateFieldPath('$status')]: {
              $ne: WorkflowStatus.Complete
            }
          }
        : {})
    }
    const deadline = Date.now() + HELD_KEY_WAIT_MS
    for (;;) {
      // Not in the session, whose transaction MongoDB has aborted
      if (await collection.findOne(holder, { projection: { _id: 1 } })) {
        return true
      }
      if (Date.now() >= deadline) {
        return false
      }
      await sleep(HELD_KEY_POLL_MS)
    }
  }

  /**
   * Stores outgoing messages, leaving any whose id is already stored as it is. A message is first claimable at its due
   * time, or when its lease ends, `leaseMs` after it's stored by the database's clock, if that's later.
   * @returns the ids of the messages that were already stored
   */
  private async insertOutgoingMessages(
    session: ClientSession | undefined,
    outgoingMessages: OutgoingMessage[]
  ): Promise<string[]> {
    if (outgoingMessages.length === 0) {
      return []
    }
    this.logger.debug('Storing outgoing messages', {
      numMessages: outgoingMessages.length
    })
    // A pipeline update, so a lease runs from $$NOW, the database's clock that claims compare with. It only sets a
    // document that isn't stored yet: one that is, which has attempts, is replaced with itself, which changes nothing.
    // Every stored value is a $literal, so a string that starts with $ isn't read as a field path.
    const operations: AnyBulkWriteOperation<OutgoingMessageDocument>[] =
      outgoingMessages.map(
        ({
          id,
          kind,
          destination,
          message,
          attributes,
          headers,
          dueAt,
          leaseMs
        }) => ({
          updateOne: {
            filter: { _id: { $eq: id } },
            update: [
              {
                $replaceWith: {
                  $cond: {
                    if: { $eq: [{ $type: '$attempts' }, 'missing'] },
                    then: {
                      $mergeObjects: [
                        {
                          $literal: {
                            _id: id,
                            kind,
                            ...(destination === undefined
                              ? {}
                              : { destination }),
                            message: encodeKeys(message),
                            attributes: encodeKeys(attributes),
                            headers: encodeKeys(headers),
                            dueAt,
                            attempts: 0
                          }
                        },
                        {
                          availableAt:
                            leaseMs === undefined
                              ? { $literal: dueAt }
                              : {
                                  $max: [
                                    { $literal: dueAt },
                                    { $add: ['$$NOW', leaseMs] }
                                  ]
                                }
                        }
                      ]
                    },
                    else: '$$ROOT'
                  }
                }
              }
            ],
            upsert: true
          }
        })
      )
    const result = await this.outgoingMessages()
      .bulkWrite(operations, { ordered: false, session })
      .catch((error: unknown) => {
        removeOperations(error)
        throw error
      })
    // Only inserted messages are upserted, so the rest were already stored
    const upsertedIndexes = new Set(Object.keys(result.upsertedIds).map(Number))
    return outgoingMessages
      .filter((_, index) => !upsertedIndexes.has(index))
      .map(({ id }) => id)
  }

  /**
   * Records that an endpoint handled a message, at the database's time, unless it already has
   * @returns false if the endpoint had already handled the message
   */
  private async insertIncomingMessage(
    session: ClientSession,
    endpoint: string,
    messageId: string
  ): Promise<boolean> {
    // An upsert rather than an insert, since a duplicate key error would abort the transaction. A record that exists
    // keeps its processedAt, so the update changes nothing. One that another open transaction has inserted fails
    // with a write conflict, which the transaction waits out.
    const result = await this.inbox().updateOne(
      { endpoint: { $eq: endpoint }, messageId: { $eq: messageId } },
      [{ $set: { processedAt: { $ifNull: ['$processedAt', '$$NOW'] } } }],
      { upsert: true, session }
    )
    return result.upsertedCount === 1
  }

  /**
   * Checks the deployment runs transactions: a replica set member reports the name of its set, and mongos, in front
   * of a sharded cluster, reports `isdbgrid`
   * @throws ReplicaSetRequired for a standalone server
   */
  private async assertTransactionsSupported(): Promise<void> {
    const hello = (await this.database.command({ hello: 1 })) as {
      setName?: string
      msg?: string
    }
    if (hello.setName === undefined && hello.msg !== 'isdbgrid') {
      throw new ReplicaSetRequired(this.configuration.databaseName)
    }
  }

  private inbox() {
    return this.database.collection<InboxDocument>(INBOX_COLLECTION_NAME)
  }

  /**
   * Reads the database server's clock, so every process claims by the same time
   */
  private async databaseTime(): Promise<Date> {
    const { localTime } = (await this.database.command({ hello: 1 })) as {
      localTime: Date
    }
    return localTime
  }

  private outgoingMessages() {
    return this.database.collection<OutgoingMessageDocument>(
      OUTGOING_MESSAGES_COLLECTION_NAME
    )
  }

  /**
   * Connects the client, which is a no-op once it's connected
   */
  private async connect(): Promise<void> {
    await this.client.connect()
    this.database = this.client.db(this.configuration.databaseName)
  }

  /**
   * Finds the collections and indexes that don't exist, and the unique indexes that are still being built
   * @param usesInbox whether the bus records the messages it handles, or else it can start while that index is built
   * @returns a description of each one that's missing
   */
  private async findMissingResources(
    collections: MongodbCollection[],
    usesInbox: boolean
  ): Promise<string[]> {
    const { databaseName } = this.configuration
    const existingCollections = new Set(
      (
        await this.database.listCollections({}, { nameOnly: true }).toArray()
      ).map(({ name }) => name)
    )
    const missing: string[] = []
    for (const { name, indexes } of collections) {
      if (!existingCollections.has(name)) {
        missing.push(`MongoDB collection ${databaseName}.${name}`)
        continue
      }
      const existingIndexes = new Map(
        (await this.database.collection(name).listIndexes().toArray()).map(
          index => [index.name as string, index] as const
        )
      )
      for (const index of indexes) {
        const existing = existingIndexes.get(index.name)
        const description = `MongoDB index ${index.name} on ${databaseName}.${name}${describeIndexOptions(index)}`
        if (!hasIndexOptions(existing, index)) {
          missing.push(description)
        } else if (
          index.options?.unique &&
          (name !== INBOX_COLLECTION_NAME || usesInbox) &&
          !(await this.isIndexUsable(name, index, existing!))
        ) {
          missing.push(
            `${description}, which is still being built, and refuses no duplicates until it's done. Wait for that, or run provisioning again, which waits for it and says if it fails`
          )
        }
      }
    }
    return missing
  }

  /**
   * Whether an index has been built. `listIndexes` gives one that's being built too, and only a replica set can say which
   * those are. A query can't use one, so this asks for values that no document has with the index as its hint, which takes
   * no other permission than reading. One that an administrator hid from queries still refuses duplicates.
   */
  private async isIndexUsable(
    collectionName: string,
    { keys }: MongodbIndex,
    { name, hidden }: Document
  ): Promise<boolean> {
    if (hidden) {
      return true
    }
    try {
      await this.database.collection(collectionName).findOne(
        Object.fromEntries(
          Object.keys(keys).map(field => [field, { $eq: '' }])
        ),
        // A secondary can still be building one that the primary has built
        { hint: name as string, readPreference: 'primaryPreferred' }
      )
      return true
    } catch (error) {
      if (hasDriverErrorCode(error, BAD_VALUE_CODE)) {
        return false
      }
      throw error
    }
  }

  private async ensureCollectionExists(collectionName: string): Promise<void> {
    this.logger.debug('Ensuring mongodb collection exists', {
      collectionName
    })
    const collectionExists = await this.database
      .listCollections({ name: collectionName }, { nameOnly: true })
      .hasNext()
    if (!collectionExists) {
      await this.database.createCollection(collectionName)
    }
  }

  /**
   * Creates the indexes this persistence relies on. Creating an index that already
   * exists is a no-op, and no other index is ever dropped, so indexes added by users
   * are left alone.
   */
  private async ensureIndexesExist(
    collectionName: string,
    indexes: MongodbCollection['indexes']
  ): Promise<void> {
    const collection = this.database.collection(collectionName)
    this.logger.debug('Ensuring indexes exist', {
      collectionName,
      indexes: indexes.map(({ name }) => name)
    })
    await Promise.all(
      // If another process is building an index already, MongoDB answers once that's done
      indexes.map(async ({ name, keys, options }) =>
        collection.createIndex(keys, { ...options, name }).catch(error => {
          // Its message quotes a key
          throw isDuplicateWorkflowKey(error)
            ? new WorkflowKeysDuplicated(
                'MongodbPersistence',
                `${this.configuration.databaseName}.${collectionName}`,
                KEY_FIELD_NAME
              )
            : error
        })
      )
    )
  }

  private async upsertWorkflowState(
    session: ClientSession | undefined,
    collectionName: string,
    { $name, $workflowId: workflowId, $version: oldVersion }: WorkflowState,
    plainWorkflowState: object,
    newVersion: number
  ): Promise<void> {
    const collection = this.database.collection(collectionName)
    if (oldVersion === 0) {
      this.logger.debug('Inserting new workflow state', {
        collectionName,
        workflowId,
        oldVersion,
        newVersion
      })
      // This is a new workflow, so just insert the data
      await collection.insertOne(
        {
          id: workflowId,
          version: newVersion,
          [WORKFLOW_DATA_FIELD_NAME]: plainWorkflowState
        },
        { session }
      )
    } else {
      this.logger.debug('Updating existing workflow state', {
        collectionName,
        workflowId,
        oldVersion,
        newVersion
      })
      const result = await collection
        .findOneAndUpdate(
          {
            id: { $eq: workflowId },
            version: oldVersion
          },
          {
            $set: {
              version: newVersion,
              [WORKFLOW_DATA_FIELD_NAME]: plainWorkflowState
            }
          },
          // mongodb 6+ returns the bare document by default while 5.x returns the
          // metadata wrapper. Ask for the wrapper so the check below behaves the
          // same whichever driver a user-supplied MongoClient comes from.
          { includeResultMetadata: true, session }
        )
        .catch((error: unknown) => {
          // In a transaction, MongoDB refuses to update what another changed since this one began, rather than find
          // no document
          throw isWriteConflict(error)
            ? new WorkflowStateVersionConflict(
                $name,
                workflowId,
                oldVersion,
                undefined,
                error
              )
            : error
        })
      if (!result?.value) {
        throw new WorkflowStateVersionConflict($name, workflowId, oldVersion)
      }
    }
  }
}

/**
 * MongoDB's error code for a write in a transaction to a document that changed since the transaction began
 */
const WRITE_CONFLICT_CODE = 112

const isWriteConflict = (error: unknown): boolean =>
  hasDriverErrorCode(error, WRITE_CONFLICT_CODE)

/**
 * MongoDB's error code for a document that a unique index refuses
 */
const DUPLICATE_KEY_CODE = 11000

/**
 * MongoDB's error code for a query it can't run, such as one with a hint that isn't an index it can use
 */
const BAD_VALUE_CODE = 2

/**
 * MongoDB's error code for an operation that ran out of its `maxTimeMS`
 */
const MAX_TIME_MS_EXPIRED_CODE = 50

/**
 * Whether a write ran out of its `maxTimeMS` before it was made, rather than while it waited for the write concern
 */
const isWriteTimedOut = (error: unknown): boolean =>
  writeRefusalOf(error)?.code === MAX_TIME_MS_EXPIRED_CODE

/**
 * How long a start in a transaction waits to see whether another that holds its key is committed. Two that arrive together
 * usually need less.
 */
const HELD_KEY_WAIT_MS = 250

const HELD_KEY_POLL_MS = 10

/**
 * How long a start without a transaction waits for one that holds its key. MongoDB makes it wait for that to end, up to its
 * `transactionLifetimeLimitSeconds`, a minute by default.
 */
const HELD_KEY_MAX_TIME_MS = 1_000

/**
 * How long confirming a start that's saved is tried again when it's cut short, as committing a transaction is
 */
const CONFIRM_RETRY_LIMIT_MS = 120_000

const CONFIRM_RETRY_DELAY_MS = 100

/**
 * Whether the unique index on the keys of workflow instances refused a document, rather than one that the application
 * added
 */
const isDuplicateWorkflowKey = (error: unknown): boolean => {
  const refusal = writeRefusalOf(error)
  return (
    refusal?.code === DUPLICATE_KEY_CODE &&
    isDeepStrictEqual(refusal.keyPattern, { [KEY_FIELD_NAME]: 1 })
  )
}

/**
 * Removes the operations that the error of a bulk write lists as failed, since they hold whole messages and errors are
 * logged
 */
const removeOperations = (error: unknown): void => {
  const { writeErrors = [] } = error as Partial<MongoBulkWriteError>
  ;[writeErrors].flat().forEach(({ err }) => {
    delete (err as { op?: unknown } | undefined)?.op
  })
}

/**
 * Resolves the collections the persistence stores documents in, with their indexes: one for outgoing messages, one for
 * the inbox, and one for each workflow state
 * @throws WorkflowStateNameReserved if a workflow state's collection is one of the others
 */
function resolveCollections(
  workflows: PersistedWorkflow[],
  databaseName: string
): MongodbCollection[] {
  const collections = new Map<string, MongodbCollection>()
  collections.set(OUTGOING_MESSAGES_COLLECTION_NAME, {
    name: OUTGOING_MESSAGES_COLLECTION_NAME,
    stores: 'outgoing messages',
    indexes: [
      {
        name: resolveIndexName(
          OUTGOING_MESSAGES_COLLECTION_NAME,
          'kind',
          'availableAt'
        ),
        keys: { kind: 1, availableAt: 1 }
      }
    ]
  })
  // Provisioned whether or not the bus uses withOutbox(), so turning the outbox on later needs no new resources
  collections.set(INBOX_COLLECTION_NAME, {
    name: INBOX_COLLECTION_NAME,
    stores: 'inbox records of handled messages',
    indexes: [
      {
        name: resolveIndexName(INBOX_COLLECTION_NAME, 'endpoint', 'messageId'),
        keys: { endpoint: 1, messageId: 1 },
        options: { unique: true }
      },
      {
        // MongoDB removes a record once it's older than the inbox keeps records
        name: resolveIndexName(INBOX_COLLECTION_NAME, 'processedAt'),
        keys: { processedAt: 1 },
        options: { expireAfterSeconds: INBOX_RETENTION_MS / 1000 }
      }
    ]
  })
  for (const { workflowStateType, lookupFields, hasKey } of workflows) {
    const { $name } = new workflowStateType()
    const name = resolveQualifiedTableName($name)
    const existing = collections.get(name)
    // States whose names collide share a collection, but the bus' own can't hold workflow state
    if (existing && existing.stores !== 'workflow state') {
      throw new WorkflowStateNameReserved(
        $name,
        `${databaseName}.${name}`,
        'MongodbPersistence'
      )
    }
    const collection: MongodbCollection = existing ?? {
      name,
      stores: 'workflow state',
      indexes: [
        {
          name: resolveIndexName(name, 'id', 'version'),
          keys: { id: 1, version: 1 }
        }
      ]
    }
    collections.set(name, collection)
    for (const field of lookupFields) {
      const indexName = resolveIndexName(name, field)
      if (!collection.indexes.some(index => index.name === indexName)) {
        collection.indexes.push({
          name: indexName,
          keys: { [resolveWorkflowStateFieldPath(field)]: 1 }
        })
      }
    }
    // No field of a state starts with $ other than the bus' own, so it can't be the name of the index on a field
    const keyIndexName = resolveIndexName(name, '$key')
    if (
      hasKey &&
      !collection.indexes.some(index => index.name === keyIndexName)
    ) {
      collection.indexes.push({
        name: keyIndexName,
        keys: { [KEY_FIELD_NAME]: 1 },
        options: {
          unique: true,
          // Or only one document could be without a key
          partialFilterExpression: { [KEY_FIELD_NAME]: { $exists: true } }
        }
      })
    }
  }
  return [...collections.values()]
}

/**
 * Whether an index exists with the options the persistence relies on, such as the inbox's unique and TTL indexes. An
 * index with the right name but without them, such as one made by hand, would let copies of a message both be handled,
 * keep records forever, or refuse a second workflow instance without a key.
 */
function hasIndexOptions(
  existing: Document | undefined,
  { options }: MongodbIndex
): boolean {
  if (!existing) {
    return false
  }
  return (
    (options?.unique === undefined || existing.unique === options.unique) &&
    (options?.expireAfterSeconds === undefined ||
      existing.expireAfterSeconds === options.expireAfterSeconds) &&
    (options?.partialFilterExpression === undefined ||
      isDeepStrictEqual(
        existing.partialFilterExpression,
        options.partialFilterExpression
      ))
  )
}

/**
 * Describes the options of an index, for the error that says it's missing
 * @example describeIndexOptions(index) => ' (unique)'
 */
function describeIndexOptions({ options }: MongodbIndex): string {
  const described = [
    ...(options?.unique ? ['unique'] : []),
    ...(options?.expireAfterSeconds === undefined
      ? []
      : [`expireAfterSeconds ${options.expireAfterSeconds}`]),
    ...(options?.partialFilterExpression
      ? [
          `partialFilterExpression ${JSON.stringify(options.partialFilterExpression)}`
        ]
      : [])
  ]
  return described.length ? ` (${described.join(', ')})` : ''
}

/**
 * Resolves the stored path of a workflow state property, as used by both queries
 * and indexes
 * @example resolveWorkflowStateFieldPath('$workflowId') => 'data.%24workflowId'
 */
function resolveWorkflowStateFieldPath(property: string): string {
  return `${WORKFLOW_DATA_FIELD_NAME}.${encodeKey(property)}`
}

/**
 * Returns a legal fully qualified schema + table name
 */
function resolveQualifiedTableName(collectionName: string): string {
  const invalidPostgresCharacters = /[^0-9a-zA-Z_.-]/g
  const normalizedTableName = collectionName
    .replace(invalidPostgresCharacters, '')
    .toLowerCase()
  const formattedTableName = toSnakeCase(normalizedTableName)
  return `${formattedTableName}`
}

/**
 * Converts pascal to snake case
 * @example MyTableName => my_table_name
 */
function toSnakeCase(value: string): string {
  return value.replace(/([A-Z])/g, c => `_${c.toLowerCase()}`)
}

/**
 * Resolves the name of an index from the fields contained in that index
 */
function resolveIndexName(tableName: string, ...fields: string[]): string {
  const normalizedTableName = tableName.replace(/"/g, '').replace('.', '_')
  return `"${normalizedTableName}_${fields.join('_')}_idx"`
}
