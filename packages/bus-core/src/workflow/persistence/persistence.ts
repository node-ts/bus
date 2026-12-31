import { ConnectionHealth } from '../../health'
import {
  ClaimOutgoingMessagesOptions,
  OutgoingMessage,
  OutgoingMessageClaim,
  OutgoingMessageRefusal,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery
} from '../../outgoing-message'
import { ProvisioningPlan } from '../../provisioning'
import { ClassConstructor, DisposeOptions } from '../../util'
import { WorkflowState } from '../workflow-state'
import { PersistenceDependencies } from './persistence-dependencies'
import { PersistenceTransaction } from './persistence-transaction'

/**
 * What a bus reads workflow state by
 */
export interface WorkflowStateQuery<
  TWorkflowState extends WorkflowState = WorkflowState
> {
  /**
   * The class of the workflow state to read. Only state with its `$name` matches.
   */
  workflowStateType: ClassConstructor<TWorkflowState>

  /**
   * The field of the workflow state to match, which is one of its `lookupFields`
   */
  field: keyof TWorkflowState & string

  /**
   * The value the field must have, as it's stored in the state: the bus passes a Date as its ISO string and a bigint
   * as its digits. It only matches a field of the same type, so `5` doesn't match `'5'`, and a field that holds an
   * array or object never matches. It's never empty, or anything but a string, a finite number or a boolean: the bus
   * doesn't query for a message whose lookup has no such value.
   */
  value: string | number | boolean

  /**
   * Whether to return state whose `$status` is `complete` too, rather than only `running`
   */
  includeCompleted: boolean
}

/**
 * A workflow state a persistence stores, and the fields of it that messages look it up by
 */
export interface PersistedWorkflow {
  /**
   * The class of the workflow state
   */
  workflowStateType: ClassConstructor<WorkflowState>

  /**
   * The fields of the workflow state that `getWorkflowState` is called with, each once, so a database typically indexes
   * them
   */
  lookupFields: string[]

  /**
   * Whether the bus saves new states with `insertWorkflowState`. Create what keeps the keys unique only then, such as a
   * column and a unique index, since it can lock a table that's in use. With `verifyResources`, check that it exists, that
   * the index is unique, and that states without a key are left out of it.
   * @default false
   */
  hasKey?: boolean
}

/**
 * The key that a new workflow state is inserted with
 */
export interface InsertWorkflowStateOptions {
  /**
   * 64 lowercase hex characters, which no other workflow uses. Compare it as it is, and don't log it.
   */
  key: string

  /**
   * Whether the state may take the key from one whose `$status` is `complete`. That state keeps everything else. Either
   * both happen or neither, unless the process stops in between without a transaction, when the key may be left free.
   */
  replaceCompleted: boolean
}

/**
 * What a bus tells its persistence when it initializes it, such as the workflows whose state it stores
 */
export interface PersistenceInitializationOptions {
  /**
   * The workflow state the bus stores in the persistence. A persistence shared by several buses is initialized by
   * each of them, with its own workflows.
   */
  workflows: PersistedWorkflow[]

  /**
   * Whether to check that everything the persistence needs exists, such as its tables and indexes, and throw
   * `ResourcesNotProvisioned` if anything doesn't. Use read-only calls, and create nothing. It's `false` when the
   * bus was configured with `withResourceVerification(false)`, or has just provisioned.
   */
  verifyResources: boolean

  /**
   * Whether the bus is configured with `withOutbox()` or `withSchedule()`, so it will begin transactions with
   * `beginTransaction()`. A
   * persistence whose database only supports transactions in some deployments, such as MongoDB on a replica set,
   * checks it can run them here, so the bus fails at startup rather than on its first message.
   * @default false
   */
  outbox?: boolean

  /**
   * Whether the bus is configured with `withDelayedDelivery({ parkAfterRefusals })`, so it will call
   * `recordRefusedOutgoingMessages`. With `verifyResources`, a persistence checks that what this needs exists, such as a
   * column.
   * @default false
   */
  parking?: boolean
}

/**
 * What a bus tells its persistence about a transaction of the outbox that it begins
 */
export interface BeginTransactionOptions {
  /**
   * The name of the message the transaction is begun for, so that the persistence can name it in its logs, or
   * `undefined` for a `bus.transaction()` or a schedule
   */
  messageName?: string | undefined

  /**
   * If given, how long the transaction may wait for the process between two statements, in milliseconds. The bus gives it
   * for a schedule, which no other instance can send while the transaction is open. Have the database roll it back after
   * that, so that a process that hangs, or whose host is gone, doesn't hold it for longer. Without it, that takes as long as
   * the database needs to notice.
   */
  timeoutMs?: number | undefined
}

/**
 * What a persistence needs to know to create the tables or collections of a bus
 */
export interface PersistenceProvisionOptions {
  /**
   * The workflow state the bus stores in the persistence
   */
  workflows: PersistedWorkflow[]

  /**
   * Only work out the plan, without connecting to the database or changing anything
   */
  dryRun: boolean

  /**
   * Whether the bus is configured with `withDelayedDelivery({ parkAfterRefusals })`. A persistence that has to change
   * something it provisioned before, such as to add a column to a table that's in use, only does so when this is set.
   * @default false
   */
  parking?: boolean
}

/**
 * Infrastructure that provides the ability to persist workflow state for long running processes, and optionally
 * messages to send later.
 *
 * Workflow state is passed to and returned from the persistence as plain JSON values (Dates as ISO strings, Maps
 * as objects, Sets as arrays and bigints as strings). The bus converts it to and from its classes with its own
 * serializer and message types, so one persistence instance can be shared by several buses. A shared persistence
 * is prepared and initialized by each bus, and only disposed by the last bus that uses it.
 *
 * A persistence that implements `storeOutgoingMessages`, `claimDueOutgoingMessages`, `deleteOutgoingMessages` and
 * `releaseOutgoingMessages` also stores messages sent with `deliverAfter` or `deliverAt`, until a started bus sends
 * them.
 *
 * A persistence that also implements `beginTransaction` and `removeIncomingMessagesBefore` can be used with
 * `withOutbox()`, which saves the workflow state and outgoing messages of each message handled in one transaction,
 * and records each message in it so a copy of the message isn't handled again.
 *
 * A persistence that implements `insertWorkflowState` can store workflows that are started by a key, of which there's one
 * instance for each value.
 *
 * A persistence that also implements `recordRefusedOutgoingMessages`, `listParkedOutgoingMessages`,
 * `replayParkedOutgoingMessages` and `removeParkedOutgoingMessages` can park stored messages that the transport keeps
 * refusing, with `withDelayedDelivery({ parkAfterRefusals })`. Implement all four or none: with only some of them, the
 * bus treats it as if it had none. Without them, `initialize()` of a bus with that setting throws `ParkingNotSupported`.
 */
export interface Persistence {
  /**
   * Gives the persistence the logger factory of a bus that uses it. The bus calls it once, from `build()`, before
   * anything else. A persistence shared by several buses is prepared by each of them.
   * @param dependencies what the persistence needs from the bus that's preparing it
   */
  prepare(dependencies: PersistenceDependencies): void

  /**
   * If provided, says what the persistence knows of its connection, for `bus.health()`. It mustn't ask the database, wait
   * or throw, since health probes call it. Give a fixed text as `reason`, never an error's, which can quote a host or
   * user.
   *
   * Return `down` once the connection is lost, with when that was as `since`, until the database answers again, `up` if it
   * works, and `unknown` if there's nothing to go by. Never `failed`, which only a transport can be.
   *
   * A bus that sends stored messages also counts the claims that reject or take 10 seconds, so this adds what's known
   * sooner, or on a bus that doesn't.
   * @returns the state of the connection
   */
  connectionHealth?(): ConnectionHealth

  /**
   * If provided, initializes the persistence implementation. This is where database connections are started. It
   * must not create anything: when `verifyResources` is set, it checks the tables, collections and indexes of the
   * workflows, and of outgoing messages if it stores them, exist, with read-only calls, and throws
   * `ResourcesNotProvisioned` naming each one that's missing.
   * @param options the workflow state the bus stores, and whether to check its storage exists
   * @throws ResourcesNotProvisioned if `verifyResources` is set and something the bus needs doesn't exist
   */
  initialize?(options: PersistenceInitializationOptions): Promise<void>

  /**
   * If provided, creates everything the persistence needs, such as a schema, a table for each workflow state with
   * indexes on the fields its messages look it up by, and a table of outgoing messages. It's run with deploy
   * credentials by `bus.provision()` (and `bus provision` from @node-ts/bus-cli), or when the bus initializes if
   * it's configured with `withAutoProvision()`. It connects to the database itself, unless it's a dry run.
   *
   * It must be idempotent: running it again, or from several processes at once, leaves what exists as it is and
   * creates what's missing.
   * @param options the workflow state the bus stores, and whether it's a dry run
   * @returns what the persistence provisions, and the permissions it needs at runtime
   */
  provision?(options: PersistenceProvisionOptions): Promise<ProvisioningPlan>

  /**
   * If provided, will dispose any resources related to the persistence. This is where things like
   * closing database connections should occur.
   *
   * The bus only waits so long for a database to answer. After that it aborts `options.signal`, and calls this even while
   * another method is in progress. Destroy the connections then, so that everything waiting on them rejects and the
   * process can end.
   * @param options the signal that ends the time to close cleanly
   */
  dispose?(options: DisposeOptions): Promise<void>

  /**
   * Reads every workflow state of a type whose field has a value
   * @param query the type of workflow state, and the field and value to match
   * @returns the matching workflow state as it was saved. The bus restores its classes, so it doesn't need to be
   * converted.
   * @example
   * const [order] = await persistence.getWorkflowState({
   *   workflowStateType: OrderWorkflowState,
   *   field: 'orderId',
   *   value: 'order-1',
   *   includeCompleted: false
   * })
   */
  getWorkflowState<TWorkflowState extends WorkflowState>(
    query: WorkflowStateQuery<TWorkflowState>
  ): Promise<TWorkflowState[]>

  /**
   * Saves a new workflow state, or updates one, if nothing else has saved it since it was read.
   *
   * A state whose `$version` is 0 is new, so insert it. Otherwise update the stored state with its `$workflowId`, only
   * if that still has the same `$version`, in one atomic statement. Either way, store the state with `$version` one
   * higher than it was given, and don't change the object it was given.
   *
   * An update keeps the key that `insertWorkflowState` stored, so change the fields it saves rather than replace the row or
   * document. A state that loses its key lets another instance start for it.
   * @param workflowState the workflow state as plain JSON values, ready to store as it is
   * @throws WorkflowStateVersionConflict if no stored state has that `$workflowId` and `$version`, so
   * that the message is retried with the latest state
   */
  saveWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType
  ): Promise<void>

  /**
   * If provided, saves a new workflow state as `saveWorkflowState` does, unless another state has its key. A bus with a
   * workflow whose `startedBy` has a mapping needs it, both here and on the transactions of `beginTransaction`, and
   * otherwise throws `WorkflowKeysNotSupported` when it's initialized.
   *
   * A state keeps its key for as long as it's stored, whether it's running or complete, and `saveWorkflowState` leaves the
   * key alone. The database has to keep it unique, such as with a unique index: looking for the key first and then
   * inserting lets two through. States without a key never conflict.
   *
   * While a transaction that hasn't ended holds the key, don't wait for longer than about a second, or a few messages for
   * one key can take every worker and connection from the others. Then throw `WorkflowKeyHeld`: the bus handles the message
   * again later, and never dead-letters it for that. Only throw it for a transaction that's open, and `WorkflowKeyConflict`
   * for a state that's saved, which counts as a failed attempt.
   * @param workflowState the workflow state as plain JSON values, whose `$version` is 0
   * @param options the key, and whether it may be taken from a completed state
   * @throws WorkflowKeyConflict if another state has the key, so that the message is retried and finds that state
   * @throws WorkflowKeyHeld if a transaction that hasn't ended holds the key, and didn't end in a short wait
   */
  insertWorkflowState?<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType,
    options: InsertWorkflowStateOptions
  ): Promise<void>

  /**
   * Whether what's stored survives a restart of the process. A bus logs a warning on its first delayed send when
   * this is `false`, since messages scheduled with `deliverAfter` or `deliverAt` are lost on restart.
   * @default undefined, which is treated as durable
   */
  readonly durable?: boolean | undefined

  /**
   * If provided, stores messages for the bus to send later, such as those sent with `deliverAfter` or
   * `deliverAt`. Without it, those sends throw `DelayedDeliveryNotSupported`. Implement it together with
   * `claimDueOutgoingMessages`, `deleteOutgoingMessages` and `releaseOutgoingMessages`.
   *
   * Any started bus that uses the same store sends the messages through its own transport, so every bus that shares
   * a store must use the same broker.
   *
   * Storing a message whose `id` is already stored leaves the stored message as it is, so storing the same messages
   * again doesn't send them twice. A message stored with a `leaseMs` isn't claimed until that long after it's stored, by the store's clock, unless it's released.
   * @param outgoingMessages the messages to store. `message`, `attributes` and `headers` are plain JSON, to store as
   * they are.
   * @returns the ids of the messages that weren't stored, because a message with the same id already was
   */
  storeOutgoingMessages?(outgoingMessages: OutgoingMessage[]): Promise<string[]>

  /**
   * If provided, claims stored messages that are due, so that only the caller sends them. A claim returns either
   * replies or sends and publishes (`options.replies`), never both, so that replies to addresses that don't work never
   * hold up other messages. However many of the other kind are due, they mustn't use up its `limit` or slow it down, so
   * index the messages by kind. A message can be claimed when its `dueAt` has passed and it isn't held by a lease. Each claim adds one to the message's `attempts`, and
   * leases it for `leaseMs` times its `attempts`, up to `maxLeaseMs`, so a message that keeps failing, such as one
   * the broker rejects, is tried less often. It isn't returned by another claim while the lease holds, and is
   * returned again after that if it hasn't been deleted, such as when the process that claimed it stopped or failed
   * to send it. A message is never deleted by a claim, however many times it's been claimed.
   *
   * Times are compared with the store's own clock, such as the database's, so processes whose clocks differ agree on
   * when a message is due and when its lease ends. Claims from several processes at once must never return the same
   * message while its lease holds.
   * @param options which messages to claim, how many, and how long to lease them for
   * @returns up to `limit` claimed messages, choosing those that have been claimable longest, ordered by `dueAt`.
   * Each is as it was stored, with its `attempts`.
   */
  claimDueOutgoingMessages?(
    options: ClaimOutgoingMessagesOptions
  ): Promise<OutgoingMessage[]>

  /**
   * If provided, deletes stored messages once they've been sent. An id that isn't stored is ignored.
   * @param ids the `id` of each message to delete
   */
  deleteOutgoingMessages?(ids: string[]): Promise<void>

  /**
   * If provided, makes claimed messages claimable again straight away, and takes back the attempt their claim
   * counted, so they're claimed as if that claim hadn't happened. The bus calls it for messages it claimed but didn't
   * try to send, such as the rest of a batch when sending pauses, and with `attempts` of 0 for messages it stored with
   * a `leaseMs` but couldn't send straight away, so they're claimed on the next check rather than when the lease
   * ends.
   *
   * Only a message whose `attempts` still match its claim is released. If its lease ended and another process
   * claimed it since, that claim counted another attempt, so the release leaves it alone. A message that isn't
   * stored is ignored.
   * @param claims the `id` of each message to release, and its `attempts` as the claim returned it
   */
  releaseOutgoingMessages?(claims: OutgoingMessageClaim[]): Promise<void>

  /**
   * If provided, counts that the transport refused messages the bus claimed, and parks those it has refused
   * `parkAfterRefusals` times. A parked message is kept, with its last error and when it was parked, but no claim
   * returns it, at any time, until it's replayed. Until then its lease stays as it is.
   *
   * Only a message whose `attempts` still match its claim is counted, in the same atomic statement, so each claim counts
   * once at most. A message that's already parked, or isn't stored, is ignored. The bus never calls it again for a claim,
   * even if it rejects.
   * @param refusals the claims that ended with a refusal, each with its error
   * @param parkAfterRefusals how many refusals park a message, which is 1 or more
   * @returns the ids of the messages this call parked
   */
  recordRefusedOutgoingMessages?(
    refusals: OutgoingMessageRefusal[],
    parkAfterRefusals: number
  ): Promise<string[]>

  /**
   * If provided, reads the messages that are parked. The bus may call it, and the two methods below, before
   * `initialize` or without it, such as from `bus failed list`, so connect to the database if that's needed.
   * @param query which parked messages to read, and how many
   * @returns up to `limit` parked messages, ordered by `id` in any order that's always the same, so that `after` can
   * continue from the last one. Leave out their bodies, attributes and addresses.
   */
  listParkedOutgoingMessages?(
    query: ParkedOutgoingMessagesQuery
  ): Promise<ParkedOutgoingMessage[]>

  /**
   * If provided, makes parked messages claimable straight away, by the store's clock, and forgets their refusals.
   * Everything else stays as it is. That includes `attempts`: a message with none looks like it fails for the first
   * time, and two of those pause sending.
   * @param ids the `id` of each message. One that isn't parked is left alone.
   * @returns the ids of the messages that were parked, and now aren't
   */
  replayParkedOutgoingMessages?(ids: string[]): Promise<string[]>

  /**
   * If provided, deletes parked messages without sending them
   * @param ids the `id` of each message. One that isn't parked is left alone.
   * @returns the ids of the messages that were deleted
   */
  removeParkedOutgoingMessages?(ids: string[]): Promise<string[]>

  /**
   * If provided, begins a transaction that workflow state is saved in, and outgoing messages stored in, until it's
   * committed. A bus configured with `withOutbox()` needs it, together with the methods that store outgoing
   * messages and `removeIncomingMessagesBefore`, and begins one for each message it handles and each
   * `bus.transaction()`. So does one with schedules, which begins one for each message they send.
   * @param options what the transaction is for
   * @returns the transaction, which holds what it needs, such as a database connection, until the bus commits it or
   * rolls it back
   */
  beginTransaction?(
    options?: BeginTransactionOptions
  ): Promise<PersistenceTransaction>

  /**
   * If provided, removes the inbox's records of handled messages, made by `PersistenceTransaction.recordIncomingMessage`,
   * that were recorded before a time. A bus configured with `withOutbox()` needs it, together with `beginTransaction`.
   * A started bus configured with `withOutbox()` or `withSchedule()`, or a scheduler, calls it every hour, outside any transaction, to
   * remove records older than the inbox keeps them, so a copy of a message delivered after that is handled again. It's
   * called again while it removes `limit` records, so remove at most that many in one short statement. If the
   * records' table or collection doesn't exist, there's nothing to remove.
   * @param before records made before this time are removed
   * @param limit the most records to remove
   * @returns how many records were removed
   */
  removeIncomingMessagesBefore?(before: Date, limit: number): Promise<number>
}
