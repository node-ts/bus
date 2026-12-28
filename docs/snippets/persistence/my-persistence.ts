import {
  ClassConstructor,
  closeOrDestroy,
  DisposeOptions,
  Logger,
  Persistence,
  PersistenceDependencies,
  PersistenceInitializationOptions,
  PersistenceProvisionOptions,
  ProvisioningPlan,
  ResourcesNotProvisioned,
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
    for (const { workflowStateType } of workflows) {
      const name = collectionName(workflowStateType)
      if (!(await this.store.collectionExists(name))) {
        missing.push(`collection ${name}`)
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
      ({ workflowStateType, lookupFields }) => ({
        name: collectionName(workflowStateType),
        indexedFields: lookupFields
      })
    )
    if (!dryRun) {
      await this.store.connect()
      for (const { name, indexedFields } of collections) {
        await this.store.createCollection(name, indexedFields)
      }
    }
    return {
      adapter: 'MyPersistence',
      resources: collections.map(({ name, indexedFields }) => ({
        type: 'collection',
        name,
        properties: { indexedFields }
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
    // Optimistic concurrency: only save over the version that was read
    const saved = await this.store.replaceIfVersion(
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
}

const collectionNameOf = (workflowState: WorkflowState) =>
  workflowState.$name.replace(/[^a-z0-9]/gi, '_')

const collectionName = (
  workflowStateConstructor: ClassConstructor<WorkflowState>
) => collectionNameOf(new workflowStateConstructor())
