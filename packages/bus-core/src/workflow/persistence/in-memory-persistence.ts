import { ConnectionHealth } from '../../health'
import { Logger } from '../../logger'
import {
  TransactionNotActive,
  TransactionNotActiveReason
} from '../../outbox/error'
import {
  ClaimOutgoingMessagesOptions,
  OutgoingMessage,
  OutgoingMessageClaim,
  OutgoingMessageRefusal,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery
} from '../../outgoing-message'
import { ClassConstructor } from '../../util'
import { pairSaveAndInsert } from '../assert-workflow-keys-supported'
import { WorkflowState, WorkflowStatus } from '../workflow-state'
import {
  OutgoingMessageStoredConcurrently,
  WorkflowKeyConflict,
  WorkflowStateNotInitialized,
  WorkflowStateVersionConflict
} from './error'
import {
  listParkedMessages,
  recordRefusals,
  removeParkedMessages,
  replayParkedMessages,
  StoredOutgoingMessage
} from './in-memory-parked-messages'
import {
  InsertWorkflowStateOptions,
  Persistence,
  PersistenceInitializationOptions,
  WorkflowStateQuery
} from './persistence'
import { PersistenceDependencies } from './persistence-dependencies'
import { PersistenceTransaction } from './persistence-transaction'

interface WorkflowStorage {
  [workflowStateName: string]: WorkflowState[]
}

/**
 * Workflow state saved in a transaction that hasn't been committed
 */
interface PendingWorkflowState {
  /**
   * The state as it was saved, with its `$version` incremented
   */
  workflowState: WorkflowState
  /**
   * The `$version` of the committed state when the transaction first saved it, or `undefined` if there was none. The
   * commit fails if it's changed since.
   */
  committedVersion: number | undefined
}

/**
 * The workflow state that has a key
 */
type KeyHolder = Pick<WorkflowState, '$name' | '$workflowId'>

/**
 * A key taken in a transaction that hasn't been committed
 */
interface PendingKey {
  holder: KeyHolder
  replaceCompleted: boolean
}

/**
 * What a transaction has changed, which is applied when it's committed
 */
interface PendingChanges {
  /**
   * Saved workflow state, by `pendingKey`
   */
  workflowStates: Map<string, PendingWorkflowState>
  /**
   * The state that takes each key. The one that has it now, if it's completed, only loses it at the commit.
   */
  keys: Map<string, PendingKey>
  outgoingMessages: OutgoingMessage[]
  /**
   * The inbox records made, by `inboxKey`, which the transaction holds until it ends
   */
  incomingMessages: Set<string>
}

const pendingKey = (workflowStateName: string, workflowId: string): string =>
  JSON.stringify([workflowStateName, workflowId])

const inboxKey = (endpoint: string, messageId: string): string =>
  JSON.stringify([endpoint, messageId])

/**
 * A non-durable in-memory persistence for storage and retrieval of workflow state, and of messages sent with
 * `deliverAfter` or `deliverAt`. Before using this, be warned that neither survives a process restart or
 * application shut down. As such this should only be used for testing, prototyping or handling unimportant
 * workflows.
 *
 * It supports `withOutbox()`. A transaction holds its changes until it's committed, then checks the workflow state it
 * saved hasn't been saved elsewhere since and applies them all at once. Its inbox records are held by the transaction
 * that made them until it ends, so another transaction that records the same message waits for it, as it would on a
 * database's unique key.
 */
export class InMemoryPersistence implements Persistence {
  /**
   * Nothing it stores survives a restart, so a bus warns on its first delayed send
   */
  readonly durable = false
  private workflowState: WorkflowStorage = {}
  /**
   * The workflow state that has each key, of those saved with `insertWorkflowState`
   */
  private keyHolders = new Map<string, KeyHolder>()
  private outgoingMessages = new Map<string, StoredOutgoingMessage>()
  /**
   * When each committed inbox record was made, by `inboxKey`
   */
  private incomingMessages = new Map<string, Date>()
  /**
   * The inbox records made by transactions that haven't ended, by `inboxKey`, each with a promise that resolves when
   * its transaction ends
   */
  private heldIncomingMessages = new Map<string, Promise<void>>()
  private logger: Logger

  /**
   * It has no connection to lose, so it's always up
   */
  connectionHealth(): ConnectionHealth {
    return { status: 'up' }
  }

  prepare(dependencies: PersistenceDependencies): void {
    this.logger = dependencies.loggerFactory(
      '@node-ts/bus-core:in-memory-persistence'
    )
  }

  /**
   * Sets up somewhere to store the state of each workflow. There's nothing to provision, so it never checks
   * anything exists. State already stored for a workflow, such as by another bus that shares this persistence, is
   * kept.
   * @param options the workflows of the bus
   */
  async initialize(options: PersistenceInitializationOptions): Promise<void> {
    for (const { workflowStateType } of options.workflows) {
      const name = new workflowStateType().$name
      this.workflowState[name] ??= []
    }
  }

  async getWorkflowState<TWorkflowState extends WorkflowState>(
    query: WorkflowStateQuery<TWorkflowState>
  ): Promise<TWorkflowState[]> {
    return this.findWorkflowState(
      this.committedWorkflowState(new query.workflowStateType().$name),
      query
    )
  }

  /**
   * Saves a copy of the workflow state with its `$version` incremented. The `$version` of the state
   * being saved must match the version held in memory, in the same way as durable persistence
   * adapters enforce optimistic concurrency.
   * @param workflowState the workflow state to save
   * @throws WorkflowStateNotInitialized if the workflow state hasn't been initialized
   * @throws WorkflowStateVersionConflict if the workflow state was saved elsewhere since it was read
   */
  async saveWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType
  ): Promise<void> {
    this.saveCommitted(workflowState)
  }

  /**
   * Saves a new workflow state as `saveWorkflowState` does, unless another has its key
   * @param workflowState the workflow state to save
   * @param options its key, and whether it may take that from a completed state
   * @throws WorkflowKeyConflict if another has it
   * @throws WorkflowStateNotInitialized if the workflow state hasn't been initialized
   */
  async insertWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType,
    { key, replaceCompleted }: InsertWorkflowStateOptions
  ): Promise<void> {
    this.assertKeyIsFree(workflowState, key, replaceCompleted, name =>
      this.committedWorkflowState(name)
    )
    this.saveCommitted(workflowState)
    this.keyHolders.set(key, holderOf(workflowState))
  }

  async storeOutgoingMessages(
    outgoingMessages: OutgoingMessage[]
  ): Promise<string[]> {
    return this.storeOutgoing(outgoingMessages)
  }

  /**
   * Claims due messages, comparing times with this process' clock
   */
  async claimDueOutgoingMessages({
    limit,
    leaseMs,
    maxLeaseMs,
    replies,
    now = new Date()
  }: ClaimOutgoingMessagesOptions): Promise<OutgoingMessage[]> {
    const nowMs = now.getTime()
    const claimed = [...this.outgoingMessages.values()]
      .filter(
        ({ availableAt, outgoingMessage }) =>
          availableAt <= nowMs && (outgoingMessage.kind === 'reply') === replies
      )
      .sort((a, b) => a.availableAt - b.availableAt)
      .slice(0, limit)
    return claimed
      .map(stored => {
        stored.attempts++
        stored.availableAt =
          nowMs + Math.min(leaseMs * stored.attempts, maxLeaseMs)
        return {
          ...copyOutgoingMessage(stored.outgoingMessage),
          attempts: stored.attempts
        }
      })
      .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
  }

  async deleteOutgoingMessages(ids: string[]): Promise<void> {
    ids.forEach(id => this.outgoingMessages.delete(id))
  }

  async releaseOutgoingMessages(claims: OutgoingMessageClaim[]): Promise<void> {
    for (const { id, attempts } of claims) {
      const stored = this.outgoingMessages.get(id)
      if (stored && stored.attempts === attempts) {
        stored.availableAt = stored.outgoingMessage.dueAt.getTime()
        stored.attempts = Math.max(stored.attempts - 1, 0)
      }
    }
  }

  async recordRefusedOutgoingMessages(
    refusals: OutgoingMessageRefusal[],
    parkAfterRefusals: number
  ): Promise<string[]> {
    return recordRefusals(this.outgoingMessages, refusals, parkAfterRefusals)
  }

  async listParkedOutgoingMessages(
    query: ParkedOutgoingMessagesQuery
  ): Promise<ParkedOutgoingMessage[]> {
    return listParkedMessages(this.outgoingMessages, query)
  }

  async replayParkedOutgoingMessages(ids: string[]): Promise<string[]> {
    return replayParkedMessages(this.outgoingMessages, ids)
  }

  async removeParkedOutgoingMessages(ids: string[]): Promise<string[]> {
    return removeParkedMessages(this.outgoingMessages, ids)
  }

  async removeIncomingMessagesBefore(
    before: Date,
    limit: number
  ): Promise<number> {
    let removed = 0
    for (const [key, recordedAt] of this.incomingMessages) {
      if (removed >= limit) {
        break
      }
      if (recordedAt < before) {
        this.incomingMessages.delete(key)
        removed++
      }
    }
    return removed
  }

  /**
   * Begins a transaction that holds the workflow state saved, the outgoing messages stored and the inbox records made
   * in it until it's committed. Reads in it see what it has saved.
   * @returns the transaction
   */
  async beginTransaction(): Promise<PersistenceTransaction> {
    const pending: PendingChanges = {
      workflowStates: new Map(),
      keys: new Map(),
      outgoingMessages: [],
      incomingMessages: new Set()
    }
    let endHeldIncomingMessages: () => void = () => undefined
    const transactionEnded = new Promise<void>(resolve => {
      endHeldIncomingMessages = () => {
        pending.incomingMessages.forEach(key =>
          this.heldIncomingMessages.delete(key)
        )
        resolve()
      }
    })
    let isActive = true
    const assertActive = (operation: string): void => {
      if (!isActive) {
        throw new TransactionNotActive(
          operation,
          InMemoryPersistence.name,
          TransactionNotActiveReason.Ended
        )
      }
    }
    return pairSaveAndInsert<Required<PersistenceTransaction>>({
      getWorkflowState: async query => {
        assertActive('getWorkflowState')
        return this.findWorkflowState(
          this.workflowStateIn(pending, new query.workflowStateType().$name),
          query
        )
      },
      saveWorkflowState: async workflowState => {
        assertActive('saveWorkflowState')
        this.saveInTransaction(pending, workflowState)
      },
      insertWorkflowState: async (workflowState, { key, replaceCompleted }) => {
        assertActive('insertWorkflowState')
        this.assertKeyIsFree(
          workflowState,
          key,
          replaceCompleted,
          name => this.workflowStateIn(pending, name),
          pending.keys.get(key)?.holder
        )
        this.saveInTransaction(pending, workflowState)
        pending.keys.set(key, {
          holder: holderOf(workflowState),
          replaceCompleted
        })
      },
      storeOutgoingMessages: async outgoingMessages => {
        assertActive('storeOutgoingMessages')
        return this.storeInTransaction(pending, outgoingMessages)
      },
      recordIncomingMessage: async (endpoint, messageId) => {
        assertActive('recordIncomingMessage')
        return this.recordInTransaction(
          pending,
          inboxKey(endpoint, messageId),
          transactionEnded,
          () => assertActive('recordIncomingMessage')
        )
      },
      commit: async () => {
        assertActive('commit')
        isActive = false
        try {
          this.applyPendingChanges(pending)
        } finally {
          endHeldIncomingMessages()
        }
      },
      rollback: async () => {
        assertActive('rollback')
        isActive = false
        endHeldIncomingMessages()
      }
    })
  }

  /**
   * Gets the number of workflow states held in memory for a workflow state type
   * @param workflowStateConstructor the type of workflow state to count
   * @returns the number of workflow states held, including completed ones
   * @throws WorkflowStateNotInitialized if the workflow state hasn't been initialized
   */
  length(workflowStateConstructor: ClassConstructor<WorkflowState>): number {
    const workflowStateName = new workflowStateConstructor().$name
    const workflowState = this.workflowState[workflowStateName]
    if (!workflowState) {
      throw new WorkflowStateNotInitialized(workflowStateName)
    }
    return workflowState.length
  }

  /**
   * Saves workflow state outside a transaction, without a pause that another save could come in
   */
  private saveCommitted(workflowState: WorkflowState): void {
    const existingWorkflowState = this.committedWorkflowState(
      workflowState.$name
    )
    const existingIndex = existingWorkflowState.findIndex(
      d => d.$workflowId === workflowState.$workflowId
    )
    assertVersionMatches(
      workflowState,
      existingIndex >= 0
        ? existingWorkflowState[existingIndex].$version
        : undefined
    )

    const updatedWorkflowState = copyWorkflowState(workflowState)
    updatedWorkflowState.$version = workflowState.$version + 1
    if (existingIndex >= 0) {
      existingWorkflowState[existingIndex] = updatedWorkflowState
    } else {
      existingWorkflowState.push(updatedWorkflowState)
    }
  }

  /**
   * The committed workflow state of a type
   * @throws WorkflowStateNotInitialized if the workflow state hasn't been initialized
   */
  private committedWorkflowState(workflowStateName: string): WorkflowState[] {
    const workflowState = this.workflowState[workflowStateName]
    if (!workflowState) {
      throw new WorkflowStateNotInitialized(workflowStateName)
    }
    return workflowState
  }

  /**
   * The workflow state of a type as a transaction sees it: the committed state, with what it has saved in its place
   */
  private workflowStateIn(
    pending: PendingChanges,
    workflowStateName: string
  ): WorkflowState[] {
    const committed = this.committedWorkflowState(workflowStateName).filter(
      ({ $workflowId }) =>
        !pending.workflowStates.has(pendingKey(workflowStateName, $workflowId))
    )
    const saved = [...pending.workflowStates.values()]
      .map(({ workflowState }) => workflowState)
      .filter(({ $name }) => $name === workflowStateName)
    return [...committed, ...saved]
  }

  /**
   * Finds the workflow state that matches a query, and returns copies of it
   */
  private findWorkflowState<TWorkflowState extends WorkflowState>(
    workflowState: WorkflowState[],
    {
      field,
      value,
      includeCompleted
    }: Pick<
      WorkflowStateQuery<TWorkflowState>,
      'field' | 'value' | 'includeCompleted'
    >
  ): TWorkflowState[] {
    return (workflowState as TWorkflowState[])
      .filter(
        data =>
          (includeCompleted || data.$status === WorkflowStatus.Running) &&
          data[field] === value
      )
      .map(copyWorkflowState)
  }

  /**
   * Saves workflow state in a transaction, with the same version check as `saveWorkflowState`
   * @throws WorkflowStateVersionConflict if the state was saved elsewhere, or earlier in the transaction, since it was
   * read
   */
  private saveInTransaction(
    pending: PendingChanges,
    workflowState: WorkflowState
  ): void {
    const key = pendingKey(workflowState.$name, workflowState.$workflowId)
    const saved = pending.workflowStates.get(key)
    const committedVersion = saved
      ? saved.committedVersion
      : this.committedWorkflowState(workflowState.$name).find(
          ({ $workflowId }) => $workflowId === workflowState.$workflowId
        )?.$version
    assertVersionMatches(
      workflowState,
      saved ? saved.workflowState.$version : committedVersion
    )
    const updatedWorkflowState = copyWorkflowState(workflowState)
    updatedWorkflowState.$version = workflowState.$version + 1
    pending.workflowStates.set(key, {
      workflowState: updatedWorkflowState,
      committedVersion
    })
  }

  /**
   * Throws if another workflow state has a key, unless that has completed and may be replaced
   * @param workflowState the state that's to have the key
   * @param workflowStateOf the workflow state of a type, as it's seen by what's inserting
   * @param holder the state that has the key
   * @throws WorkflowKeyConflict
   */
  private assertKeyIsFree(
    { $name, $workflowId }: KeyHolder,
    key: string,
    replaceCompleted: boolean,
    workflowStateOf: (workflowStateName: string) => WorkflowState[],
    holder = this.keyHolders.get(key)
  ): void {
    if (!holder) {
      return
    }
    const isCompleted = workflowStateOf(holder.$name).some(
      state =>
        state.$workflowId === holder.$workflowId &&
        state.$status === WorkflowStatus.Complete
    )
    if (!replaceCompleted || !isCompleted) {
      throw new WorkflowKeyConflict($name, $workflowId)
    }
  }

  /**
   * Stores outgoing messages in a transaction
   * @returns the ids of the messages already stored, or stored earlier in the transaction
   */
  private storeInTransaction(
    pending: PendingChanges,
    outgoingMessages: OutgoingMessage[]
  ): string[] {
    const duplicateIds: string[] = []
    for (const outgoingMessage of outgoingMessages) {
      const isDuplicate =
        this.outgoingMessages.has(outgoingMessage.id) ||
        pending.outgoingMessages.some(({ id }) => id === outgoingMessage.id)
      if (isDuplicate) {
        duplicateIds.push(outgoingMessage.id)
      } else {
        const { leaseMs } = outgoingMessage
        pending.outgoingMessages.push({
          ...copyOutgoingMessage(outgoingMessage),
          // Copies leave the lease out, but it's needed at the commit, which is when it starts
          ...(leaseMs === undefined ? {} : { leaseMs })
        })
      }
    }
    return duplicateIds
  }

  /**
   * Records a message in the inbox in a transaction, waiting for any other transaction that holds the same record to
   * end first, as a database's unique key would
   * @param transactionEnded resolves when this transaction ends, for other transactions that wait on its records
   * @returns false if the record was committed, or is already held by this transaction
   */
  private async recordInTransaction(
    pending: PendingChanges,
    key: string,
    transactionEnded: Promise<void>,
    assertActive: () => void
  ): Promise<boolean> {
    while (true) {
      if (pending.incomingMessages.has(key) || this.incomingMessages.has(key)) {
        return false
      }
      const heldByAnother = this.heldIncomingMessages.get(key)
      if (!heldByAnother) {
        break
      }
      // Recorded when it was committed, or released when it was rolled back
      await heldByAnother
      // It may have been rolled back while it waited, and then nothing would release what it records
      assertActive()
    }
    pending.incomingMessages.add(key)
    this.heldIncomingMessages.set(key, transactionEnded)
    return true
  }

  /**
   * Applies what a transaction changed, all at once
   * @throws WorkflowStateVersionConflict if workflow state the transaction saved has been saved elsewhere since, in
   * which case nothing is applied
   * @throws WorkflowKeyConflict if another transaction took a key since this one did, in which case nothing is applied
   * @throws OutgoingMessageStoredConcurrently if another transaction stored an outgoing message with the same id since
   * this one stored it, in which case nothing is applied, as a database would only report the duplicate once the other
   * transaction ended
   */
  private applyPendingChanges(pending: PendingChanges): void {
    const pendingWorkflowStates = [...pending.workflowStates.values()]
    // Checked before anything is applied, so a conflict keeps none of the transaction's changes
    for (const { workflowState, committedVersion } of pendingWorkflowStates) {
      const currentVersion = this.committedWorkflowState(
        workflowState.$name
      ).find(
        ({ $workflowId }) => $workflowId === workflowState.$workflowId
      )?.$version
      if (currentVersion !== committedVersion) {
        throw new WorkflowStateVersionConflict(
          workflowState.$name,
          workflowState.$workflowId,
          committedVersion ?? 0,
          currentVersion
        )
      }
    }
    for (const [key, { holder, replaceCompleted }] of pending.keys) {
      this.assertKeyIsFree(holder, key, replaceCompleted, name =>
        this.workflowStateIn(pending, name)
      )
    }
    // The bus sends the messages it was told were stored, so one stored by another transaction meanwhile can't be
    // skipped silently
    const storedConcurrently = pending.outgoingMessages.find(({ id }) =>
      this.outgoingMessages.has(id)
    )
    if (storedConcurrently) {
      throw new OutgoingMessageStoredConcurrently(storedConcurrently.id)
    }
    for (const { workflowState } of pendingWorkflowStates) {
      const existingWorkflowState = this.committedWorkflowState(
        workflowState.$name
      )
      const existingIndex = existingWorkflowState.findIndex(
        ({ $workflowId }) => $workflowId === workflowState.$workflowId
      )
      if (existingIndex >= 0) {
        existingWorkflowState[existingIndex] = workflowState
      } else {
        existingWorkflowState.push(workflowState)
      }
    }
    pending.keys.forEach(({ holder }, key) => this.keyHolders.set(key, holder))
    this.storeOutgoing(pending.outgoingMessages)
    const recordedAt = new Date()
    pending.incomingMessages.forEach(key =>
      this.incomingMessages.set(key, recordedAt)
    )
  }

  /**
   * Stores outgoing messages, skipping any whose id is already stored
   * @returns the ids of the messages that were already stored
   */
  private storeOutgoing(outgoingMessages: OutgoingMessage[]): string[] {
    const duplicateIds: string[] = []
    for (const outgoingMessage of outgoingMessages) {
      if (this.outgoingMessages.has(outgoingMessage.id)) {
        duplicateIds.push(outgoingMessage.id)
        continue
      }
      this.outgoingMessages.set(outgoingMessage.id, {
        outgoingMessage: copyOutgoingMessage(outgoingMessage),
        availableAt: Math.max(
          outgoingMessage.dueAt.getTime(),
          outgoingMessage.leaseMs === undefined
            ? 0
            : Date.now() + outgoingMessage.leaseMs
        ),
        attempts: 0
      })
    }
    return duplicateIds
  }
}

/**
 * Checks the `$version` of workflow state being saved matches the version held, as durable persistence adapters do
 * to enforce optimistic concurrency
 * @param heldVersion the `$version` held, or `undefined` if none is held, in which case a new state must have
 * `$version` 0
 * @throws WorkflowStateVersionConflict if they don't match
 */
const assertVersionMatches = (
  workflowState: WorkflowState,
  heldVersion: number | undefined
): void => {
  const isVersionMatched =
    heldVersion === undefined
      ? workflowState.$version === 0
      : heldVersion === workflowState.$version
  if (!isVersionMatched) {
    throw new WorkflowStateVersionConflict(
      workflowState.$name,
      workflowState.$workflowId,
      workflowState.$version,
      heldVersion
    )
  }
}

const holderOf = ({ $name, $workflowId }: WorkflowState): KeyHolder => ({
  $name,
  $workflowId
})

// Copies are kept and returned so that changes made by callers can't bypass the version check
const copyWorkflowState = <TWorkflowState extends WorkflowState>(
  workflowState: TWorkflowState
): TWorkflowState =>
  Object.assign(
    Object.create(Object.getPrototypeOf(workflowState)),
    workflowState
  )

// Copies are kept and returned, like a database would, so that changes made by callers don't reach the store
const copyOutgoingMessage = (
  outgoingMessage: OutgoingMessage
): OutgoingMessage => {
  const { message, attributes, headers } = JSON.parse(
    JSON.stringify(outgoingMessage)
  ) as OutgoingMessage
  // A lease given when storing isn't returned, as a database wouldn't return it
  return {
    id: outgoingMessage.id,
    kind: outgoingMessage.kind,
    message,
    attributes,
    headers,
    dueAt: new Date(outgoingMessage.dueAt.getTime()),
    ...(outgoingMessage.destination === undefined
      ? {}
      : { destination: outgoingMessage.destination })
  }
}
