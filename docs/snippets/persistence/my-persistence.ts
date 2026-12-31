import {
  ClassConstructor,
  closeOrDestroy,
  DisposeOptions,
  InsertWorkflowStateOptions,
  Logger,
  Persistence,
  PersistenceDependencies,
  PersistenceInitializationOptions,
  PersistenceProvisionOptions,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  WorkflowKeyConflict,
  WorkflowState,
  WorkflowStateQuery,
  WorkflowStateVersionConflict,
  WorkflowStatus
} from '@node-ts/bus-core'
import { DocumentStore } from './document-store.js'

export class MyPersistence implements Persistence {
  private logger!: Logger

  constructor(private readonly store: DocumentStore) {}

  // Called by each bus that uses the persistence
  prepare(dependencies: PersistenceDependencies): void {
    this.logger = dependencies.loggerFactory('my-org:my-persistence')
  }

  // Connect, and create nothing: only check that what provision() creates exists
  async initialize({
    workflows,
    verifyResources
  }: PersistenceInitializationOptions): Promise<void> {
    await this.store.connect()
    if (!verifyResources) {
      return
    }
    const missing: string[] = []
    for (const { workflowStateType, hasKey } of workflows) {
      const name = collectionName(workflowStateType)
      if (!(await this.store.collectionExists(name))) {
        missing.push(`collection ${name}`)
      }
      if (hasKey && !(await this.store.uniqueIndexExists(name, 'key'))) {
        missing.push(`unique index on key of ${name}`)
      }
    }
    if (missing.length) {
      throw new ResourcesNotProvisioned('MyPersistence', missing)
    }
  }

  // Destroys the connections once the bus' time to close is up
  async dispose({ signal }: DisposeOptions): Promise<void> {
    await closeOrDestroy(
      async () => this.store.close(),
      () => this.store.destroy(),
      signal
    )
  }

  // Create somewhere to store each workflow state, indexed by the fields its messages are looked up by. Run at
  // deploy time by `bus provision`, or at startup with withAutoProvision(). It must be safe to run again.
  async provision({
    workflows,
    dryRun
  }: PersistenceProvisionOptions): Promise<ProvisioningPlan> {
    const collections = workflows.map(
      ({ workflowStateType, lookupFields, hasKey }) => ({
        name: collectionName(workflowStateType),
        indexedFields: lookupFields,
        // Only the workflows that are started by a key
        ...(hasKey && { uniqueFields: ['key'] })
      })
    )
    if (!dryRun) {
      await this.store.connect()
      for (const { name, indexedFields, uniqueFields = [] } of collections) {
        await this.store.createCollection(name, indexedFields)
        for (const field of uniqueFields) {
          await this.store.createUniqueIndex(name, field)
        }
      }
    }
    return {
      adapter: 'MyPersistence',
      resources: collections.map(({ name, ...properties }) => ({
        type: 'collection',
        name,
        properties
      }))
    }
  }

  async getWorkflowState<TWorkflowState extends WorkflowState>({
    workflowStateType,
    field,
    value,
    includeCompleted
  }: WorkflowStateQuery<TWorkflowState>): Promise<TWorkflowState[]> {
    const documents = await this.store.find(collectionName(workflowStateType), {
      [`data.${field}`]: value,
      ...(!includeCompleted && { 'data.$status': WorkflowStatus.Running })
    })
    // Return the state as it was stored. The bus restores its classes.
    return documents.map(document => document.data as TWorkflowState)
  }

  async saveWorkflowState<TWorkflowState extends WorkflowState>(
    workflowState: TWorkflowState
  ): Promise<void> {
    const collection = collectionNameOf(workflowState)
    const document = {
      id: workflowState.$workflowId,
      version: workflowState.$version + 1,
      data: { ...workflowState, $version: workflowState.$version + 1 }
    }
    if (workflowState.$version === 0) {
      await this.store.insert(collection, document)
      return
    }
    // Optimistic concurrency: only save over the version that was read. Change these fields and no others: a workflow
    // that's started by a key would lose its key if the whole document was replaced.
    const saved = await this.store.updateIfVersion(
      collection,
      workflowState.$version,
      document
    )
    if (!saved) {
      this.logger.debug('Workflow state was changed by another handler', {
        workflowId: workflowState.$workflowId
      })
      // Throwing returns the message to the queue, so it's retried with the latest state
      throw new WorkflowStateVersionConflict(
        workflowState.$name,
        workflowState.$workflowId,
        workflowState.$version,
        undefined
      )
    }
  }

  // Optional, for workflows that are started by a key. A unique index decides which of two inserts wins.
  async insertWorkflowState<TWorkflowState extends WorkflowState>(
    workflowState: TWorkflowState,
    { key, replaceCompleted }: InsertWorkflowStateOptions
  ): Promise<void> {
    const collection = collectionNameOf(workflowState)
    const insert = async () =>
      this.store.insertIfUnique(collection, {
        id: workflowState.$workflowId,
        version: 1,
        data: { ...workflowState, $version: 1 },
        key
      })
    const freeCompleted = async () =>
      this.store.removeField(collection, 'key', {
        key,
        'data.$status': WorkflowStatus.Complete
      })

    const isInserted =
      (await insert()) ||
      (replaceCompleted && (await freeCompleted()) > 0 && (await insert()))
    if (!isInserted) {
      // The message is retried, and then finds the instance that has the key
      throw new WorkflowKeyConflict(
        workflowState.$name,
        workflowState.$workflowId
      )
    }
  }
}

const collectionNameOf = (workflowState: WorkflowState) =>
  workflowState.$name.replace(/[^a-z0-9]/gi, '_')

const collectionName = (
  workflowStateConstructor: ClassConstructor<WorkflowState>
) => collectionNameOf(new workflowStateConstructor())
