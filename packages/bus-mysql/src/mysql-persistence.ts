import {
  BeginTransactionOptions,
  ClaimOutgoingMessagesOptions,
  DisposeOptions,
  InsertWorkflowStateOptions,
  Logger,
  OutgoingMessage,
  OutgoingMessageClaim,
  OutgoingMessageRefusal,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery,
  Persistence,
  PersistenceDependencies,
  PersistenceInitializationOptions,
  PersistenceProvisionOptions,
  PersistenceTransaction,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  WorkflowState,
  WorkflowStateQuery
} from '@node-ts/bus-core'
import { Pool, PoolConnection } from 'mysql2/promise'
import { InvalidDatabaseName } from './error'
import { MysqlConfiguration } from './mysql-configuration'
import { MysqlConnections } from './mysql-connections'
import {
  deleteIncomingMessage,
  deleteIncomingMessagesBefore,
  insertIncomingMessage
} from './mysql-inbox'
import {
  claimOutgoingMessages,
  deleteOutgoingMessages,
  insertOutgoingMessages,
  releaseOutgoingMessages
} from './mysql-outgoing-messages'
import {
  deleteParkedMessages,
  recordRefusals,
  replayParkedMessages,
  selectParkedMessages
} from './mysql-parked-messages'
import { MysqlPersistenceTransaction } from './mysql-persistence-transaction'
import { assertSettingsSupported } from './mysql-settings'
import {
  begin,
  ErrorNumber,
  hasErrorNumber,
  isInTransaction,
  MYSQL_PERSISTENCE_NAME,
  qualifyName,
  run
} from './mysql-sql'
import {
  assertVersionSupported,
  createMissingResources,
  createPlan,
  findMissingResources,
  INBOX_TABLE_NAME,
  OUTGOING_MESSAGES_TABLE_NAME,
  resolveTables
} from './mysql-tables'
import { insertWithKey, reportHeldKey } from './mysql-workflow-key'
import { saveWorkflowState, selectWorkflowState } from './mysql-workflow-state'

/**
 * The savepoint that shows whether a statement of a handler ended the transaction
 */
const SAVEPOINT = 'bus_before_statement'

/**
 * How long removing an inbox record waits for the transaction that made it, if the server may still be running that. It's
 * MySQL's default, whatever the server's is, as that could be years.
 */
const REMOVAL_LOCK_TIMEOUT_S = 50

/**
 * Stores workflow state, and messages sent with `deliverAfter` or `deliverAt`, in MySQL 8.4 or MariaDB 10.11, or a later
 * version of either.
 *
 * It supports `withOutbox()`: each message is handled in a transaction on a connection of the pool, which handlers can
 * write their own data in with `mysqlTransaction(ctx)`. The connection is held until the transaction ends, so give the
 * pool more connections (`connectionLimit`, 10 by default) than the bus' concurrency.
 */
export class MysqlPersistence implements Persistence {
  /**
   * What it stores is kept in the database, so it survives a restart
   */
  readonly durable = true
  private logger: Logger
  private readonly connections: MysqlConnections

  /**
   * @param configuration the connection and database
   * @param pool a pool of `mysql2/promise` to use instead of one made from `connection`. A pool of `mysql2` itself has one
   * as `pool.promise()`.
   */
  constructor(
    private readonly configuration: MysqlConfiguration,
    pool?: Pool
  ) {
    this.connections = new MysqlConnections(
      configuration.connection,
      () => this.logger,
      pool
    )
  }

  prepare(dependencies: PersistenceDependencies): void {
    this.logger = dependencies.loggerFactory(
      '@node-ts/bus-mysql:mysql-persistence'
    )
  }

  /**
   * Checks that the database isn't too old, that text and rows come through the pool's connections unchanged, and, unless
   * `verifyResources` is off, that the tables, the indexes and the columns that workflows are looked up in exist. For a
   * workflow with a key, it also checks the column and unique index that keep it unique. It creates nothing.
   * @param options the workflows of the bus, and whether to check their tables exist
   * @throws InvalidDatabaseName if `databaseName` can't be the name of a database
   * @throws DatabaseVersionNotSupported if the database is too old
   * @throws DatabaseSettingNotSupported if a setting of the pool or server would lose data, such as its `charset`
   * @throws ResourcesNotProvisioned if the database, a table or an index doesn't exist
   * @throws the error of the driver or Node.js if it can't connect, with what to check in its message and `help`
   */
  async initialize(options: PersistenceInitializationOptions): Promise<void> {
    this.logger.info('Initializing MySQL persistence...')
    const { databaseName } = this.configuration
    assertValidDatabaseName(databaseName)
    const missingResources = await this.connections.inTransaction(
      async connection => {
        await assertVersionSupported(connection)
        await assertSettingsSupported(connection)
        return options.verifyResources
          ? findMissingResources(
              connection,
              databaseName,
              resolveTables(options.workflows)
            )
          : []
      }
    )
    if (missingResources.length) {
      throw new ResourcesNotProvisioned(
        MYSQL_PERSISTENCE_NAME,
        missingResources
      )
    }
    this.logger.info('MySQL persistence initialized')
  }

  /**
   * Creates the database, the `bus_outgoing_messages` and `bus_inbox` tables, and a `bus_workflow_` table for each workflow
   * state, with an indexed virtual column for each field its messages look it up by. Only the table of a workflow whose
   * `startedBy` has a mapping also gets a column for its key, with a unique index. Each is only created if it doesn't
   * exist, and it's safe to run from several processes at once.
   *
   * It needs permission to create tables in the database, to alter and index those of workflows, and to create the
   * database if it doesn't exist.
   * @param options the workflows of the bus, and whether it's a dry run
   * @returns the database, tables and indexes, and the grants the persistence needs at runtime
   * @throws InvalidDatabaseName if `databaseName` can't be the name of a database
   * @throws DatabaseVersionNotSupported if the database is too old
   * @throws DatabaseSettingNotSupported if a setting of the pool or server would lose data, such as its `charset`
   * @throws TableLocked if an index has to be added to a table that exists, and transactions that use it don't end
   * @throws ResourcesNotProvisioned if there's an index with the name of the one on a workflow's keys that isn't unique, or
   * is on something else
   * @throws WorkflowKeysDuplicated if that index can't be made because instances have the same key already
   * @throws the error of the driver or Node.js if it can't connect, with what to check in its message and `help`
   */
  async provision(
    options: PersistenceProvisionOptions
  ): Promise<ProvisioningPlan> {
    const { databaseName } = this.configuration
    assertValidDatabaseName(databaseName)
    const tables = resolveTables(options.workflows)
    const plan = createPlan(databaseName, tables)
    if (!options.dryRun) {
      this.logger.info('Provisioning MySQL persistence', {
        resources: plan.resources.length
      })
      await createMissingResources(
        this.connections,
        this.logger,
        databaseName,
        tables
      )
    }
    return plan
  }

  /**
   * Ends the pool, including one that was passed in
   * @param options once its signal is aborted, it destroys the connections of a pool it made. It can't destroy those of one
   * that was passed in, so it only stops waiting for them.
   */
  async dispose(options?: DisposeOptions): Promise<void> {
    this.logger.info('Disposing MySQL persistence...')
    await this.connections.dispose(options?.signal)
    this.logger.info('MySQL persistence disposed')
  }

  async getWorkflowState<TWorkflowState extends WorkflowState>(
    query: WorkflowStateQuery<TWorkflowState>
  ): Promise<TWorkflowState[]> {
    return this.connections.inTransaction(async connection =>
      selectWorkflowState(connection, this.configuration.databaseName, query)
    )
  }

  async saveWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType
  ): Promise<void> {
    await this.connections.inTransaction(async connection =>
      saveWorkflowState(
        connection,
        this.configuration.databaseName,
        workflowState
      )
    )
  }

  async insertWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType,
    options: InsertWorkflowStateOptions
  ): Promise<void> {
    await reportHeldKey(workflowState, async () =>
      this.connections.inTransaction(async connection =>
        insertWithKey(
          connection,
          this.configuration.databaseName,
          workflowState,
          options
        )
      )
    )
  }

  async storeOutgoingMessages(
    outgoingMessages: OutgoingMessage[]
  ): Promise<string[]> {
    this.logger.debug('Storing outgoing messages', {
      numMessages: outgoingMessages.length
    })
    return this.connections.inTransaction(async connection =>
      insertOutgoingMessages(
        connection,
        this.outgoingMessagesTable(),
        outgoingMessages
      )
    )
  }

  /**
   * Claims due messages, comparing times with the database's clock unless `now` is given
   */
  async claimDueOutgoingMessages(
    options: ClaimOutgoingMessagesOptions
  ): Promise<OutgoingMessage[]> {
    const claimed = await this.connections.inTransaction(async connection =>
      claimOutgoingMessages(connection, this.outgoingMessagesTable(), options)
    )
    if (claimed.length > 0) {
      this.logger.debug('Claimed due outgoing messages', {
        numMessages: claimed.length
      })
    }
    return claimed
  }

  async deleteOutgoingMessages(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return
    }
    this.logger.debug('Deleting outgoing messages', { numMessages: ids.length })
    await this.connections.inTransaction(async connection =>
      deleteOutgoingMessages(connection, this.outgoingMessagesTable(), ids)
    )
  }

  async releaseOutgoingMessages(claims: OutgoingMessageClaim[]): Promise<void> {
    if (claims.length === 0) {
      return
    }
    this.logger.debug('Releasing outgoing messages', {
      numMessages: claims.length
    })
    await this.connections.inTransaction(async connection =>
      releaseOutgoingMessages(connection, this.outgoingMessagesTable(), claims)
    )
  }

  async recordRefusedOutgoingMessages(
    refusals: OutgoingMessageRefusal[],
    parkAfterRefusals: number
  ): Promise<string[]> {
    if (refusals.length === 0) {
      return []
    }
    return this.connections.inTransaction(async connection =>
      recordRefusals(
        connection,
        this.outgoingMessagesTable(),
        refusals,
        parkAfterRefusals
      )
    )
  }

  /**
   * Reads parked messages. Like replaying and removing them, it can be called without `initialize()`.
   * @throws ResourcesNotProvisioned if the table of outgoing messages doesn't exist
   */
  async listParkedOutgoingMessages(
    query: ParkedOutgoingMessagesQuery
  ): Promise<ParkedOutgoingMessage[]> {
    return this.withParkedMessages(async (connection, table) =>
      selectParkedMessages(connection, table, query)
    )
  }

  async replayParkedOutgoingMessages(ids: string[]): Promise<string[]> {
    return this.withParkedMessages(async (connection, table) =>
      replayParkedMessages(connection, table, ids)
    )
  }

  async removeParkedOutgoingMessages(ids: string[]): Promise<string[]> {
    return this.withParkedMessages(async (connection, table) =>
      deleteParkedMessages(connection, table, ids)
    )
  }

  /**
   * Removes up to `limit` inbox records made before a time, comparing it with when the database recorded them. There's
   * nothing to remove when the inbox table doesn't exist.
   */
  async removeIncomingMessagesBefore(
    before: Date,
    limit: number
  ): Promise<number> {
    const removed = await deleteIncomingMessagesBefore(
      this.connections,
      this.inboxTable(),
      before,
      limit
    )
    this.logger.debug('Removed old inbox records', { numRecords: removed })
    return removed
  }

  /**
   * Takes a connection out of the pool and begins a transaction on it, which holds the connection until it's committed or
   * rolled back. Handlers get at it with `mysqlTransaction(ctx)`.
   * @param options with `timeoutMs`, the database closes the connection, which rolls the transaction back, once it has
   * waited that long for the next statement
   * @returns the transaction
   */
  async beginTransaction(
    options?: BeginTransactionOptions
  ): Promise<PersistenceTransaction> {
    const { databaseName } = this.configuration
    const inboxTable = this.inboxTable()
    const outgoingMessagesTable = this.outgoingMessagesTable()
    const hasTimeout = options?.timeoutMs !== undefined
    const connection = await this.connections.checkOut()
    try {
      if (hasTimeout) {
        // MySQL has no limit for an idle transaction, only for an idle session, so the connection isn't used again
        await run(
          connection,
          `set session wait_timeout = ${Math.ceil(options.timeoutMs! / 1_000)}`
        )
      }
      await begin(connection)
    } catch (error) {
      connection.destroy()
      throw error
    }
    this.logger.debug('Began transaction')
    return new MysqlPersistenceTransaction(
      connection,
      this.logger,
      {
        getWorkflowState: async query =>
          selectWorkflowState(connection, databaseName, query),
        saveWorkflowState: async workflowState =>
          saveWorkflowState(connection, databaseName, workflowState),
        insertWorkflowState: async (workflowState, insertOptions) =>
          reportHeldKey(workflowState, async () =>
            insertWithKey(
              connection,
              databaseName,
              workflowState,
              insertOptions
            )
          ),
        storeOutgoingMessages: async outgoingMessages =>
          insertOutgoingMessages(
            connection,
            outgoingMessagesTable,
            outgoingMessages
          ),
        recordIncomingMessage: async (endpoint, messageId) =>
          insertIncomingMessage(connection, inboxTable, endpoint, messageId),
        removeIncomingMessage: async (record, mayStillCommit) =>
          this.connections.inTransaction(
            async other =>
              deleteIncomingMessage(other, inboxTable, record, mayStillCommit),
            mayStillCommit ? REMOVAL_LOCK_TIMEOUT_S : undefined
          ),
        isOpen: async () => isInTransaction(await run(connection, 'do 0')),
        setSavepoint: async () => {
          await run(connection, `savepoint ${SAVEPOINT}`)
        },
        releaseSavepoint: async () => {
          try {
            await run(connection, `release savepoint ${SAVEPOINT}`)
            return true
          } catch (error) {
            if (hasErrorNumber(error, ErrorNumber.UnknownSavepoint)) {
              return false
            }
            throw error
          }
        }
      },
      options?.messageName,
      hasTimeout
    )
  }

  /**
   * Does something with parked messages, on a bus that may never have checked that their table exists
   */
  private async withParkedMessages<TResult>(
    work: (connection: PoolConnection, table: string) => Promise<TResult>
  ): Promise<TResult> {
    assertValidDatabaseName(this.configuration.databaseName)
    const table = this.outgoingMessagesTable()
    try {
      return await this.connections.inTransaction(async connection =>
        work(connection, table)
      )
    } catch (error) {
      if (
        hasErrorNumber(
          error,
          ErrorNumber.NoSuchTable,
          ErrorNumber.UnknownDatabase
        )
      ) {
        throw new ResourcesNotProvisioned(MYSQL_PERSISTENCE_NAME, [
          `MySQL table ${table}`
        ])
      }
      throw error
    }
  }

  private outgoingMessagesTable(): string {
    return qualifyName(
      this.configuration.databaseName,
      OUTGOING_MESSAGES_TABLE_NAME
    )
  }

  private inboxTable(): string {
    return qualifyName(this.configuration.databaseName, INBOX_TABLE_NAME)
  }
}

/**
 * Throws if a name can't be that of a MySQL database
 * @throws InvalidDatabaseName
 */
const assertValidDatabaseName = (databaseName: string): void => {
  if (
    typeof databaseName !== 'string' ||
    !/^[^\0]{0,63}[^\0\s]$/u.test(databaseName)
  ) {
    throw new InvalidDatabaseName(databaseName)
  }
}
