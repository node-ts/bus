import {
  Logger,
  PersistenceTransaction,
  serializeError,
  TransactionNotActive,
  TransactionNotActiveReason,
  TransactionRollbackReason,
  TransactionRolledBack
} from '@node-ts/bus-core'
import { PoolConnection } from 'mysql2/promise'
import { TransactionEndedEarly, TransactionStatementRefused } from './error'
import { InboxRecord } from './mysql-inbox'
import {
  begin,
  COMMIT,
  ErrorNumber,
  hasErrorNumber,
  isReadOnlyError,
  MYSQL_PERSISTENCE_NAME,
  Queryable,
  ROLLBACK,
  run
} from './mysql-sql'

/**
 * What a transaction does, other than ending it. All but `removeIncomingMessage` do it on its connection.
 */
export interface TransactionOperations extends Pick<
  Required<PersistenceTransaction>,
  | 'getWorkflowState'
  | 'saveWorkflowState'
  | 'insertWorkflowState'
  | 'storeOutgoingMessages'
> {
  /**
   * @returns the record, or `undefined` if the endpoint had already handled the message
   */
  recordIncomingMessage(
    endpoint: string,
    messageId: string
  ): Promise<InboxRecord | undefined>

  /**
   * Removes the record on another connection, in a transaction of its own
   * @param mayStillCommit whether the server may still be running this transaction, so that its end has to be waited for
   * @returns whether the record was there
   */
  removeIncomingMessage(
    record: InboxRecord,
    mayStillCommit: boolean
  ): Promise<boolean>

  /**
   * Asks the server whether the transaction is still open
   * @throws the error of the driver if the connection is lost
   */
  isOpen(): Promise<boolean>

  /**
   * Sets a savepoint, which the server forgets when the transaction ends
   */
  setSavepoint(): Promise<void>

  /**
   * @returns whether the savepoint was still there, so it's still the same transaction
   * @throws the error of the driver if the connection is lost
   */
  releaseSavepoint(): Promise<boolean>
}

/**
 * The client a handler gets from `mysqlTransaction(ctx)`: only `query` and `execute`, as in `mysql2/promise`, since the
 * bus begins, commits and releases the transaction itself
 */
export type MysqlTransactionClient = Queryable

/**
 * The connection that a transaction runs on until it ends
 */
export type TransactionConnection = Queryable &
  Pick<PoolConnection, 'release' | 'destroy'>

/**
 * What can come before a statement: spaces and comments, such as those that tracing adds. The server runs what's in one
 * that starts with an exclamation mark.
 */
const COMMENTS = String.raw`^(?:\s|/\*(?!M?!)(?:[^*]|\*(?!/))*\*/|(?:--(?=\s)|#)[^\n]*\n)*`

/**
 * Finds a statement that begins or ends a transaction. MySQL commits the open one when another begins. Going back to a
 * savepoint doesn't end it.
 */
const TRANSACTION_STATEMENT = new RegExp(
  String.raw`${COMMENTS}(begin|start\s+transaction|commit|rollback(?!\s+(?:work\s+)?to\b))\b`,
  'i'
)

/**
 * Finds a single statement that never ends the transaction. Any other might, such as `create table`, or `call` for a
 * procedure that commits. Those on savepoints have to be here, since the bus' own would get in their way.
 */
const NEVER_ENDS_TRANSACTION = new RegExp(
  String.raw`${COMMENTS}(?:select|insert|update|delete|replace|with|savepoint|release|rollback)\b[^;]*(?:;\s*)?$`,
  'i'
)

/**
 * The errors with which the server rolls the whole transaction back, or may, depending on its settings
 */
const ROLLBACK_ERRORS = [ErrorNumber.Deadlock, ErrorNumber.LockWaitTimeout]

/**
 * A transaction of `MysqlPersistence`, on a connection taken out of its pool. Handlers query it through
 * `mysqlTransaction(ctx)`. Internal: it isn't exported from the package.
 *
 * After a deadlock, the server has rolled the transaction back, and the connection runs whatever comes next by itself,
 * committing each statement. So statements run one at a time, and none runs once the transaction isn't open any more, or
 * once one that would end it was refused.
 *
 * Some statements commit it, and what they return doesn't always show it: `analyze table` returns only rows, and after a
 * procedure that commits and begins another, a transaction is open. So a savepoint is set before any that might.
 */
export class MysqlPersistenceTransaction implements PersistenceTransaction {
  private isActive = true
  private hasRun = false
  /**
   * Why nothing more may run, although the bus hasn't ended the transaction: it isn't open any more, or a handler tried to
   * end it
   */
  private endedBy: Error | undefined
  /**
   * Whether a statement ran that can commit, and the transaction isn't known to have survived it
   */
  private mayBeCommitted = false
  /**
   * Settles with the last statement, and never rejects
   */
  private lastStatement: Promise<unknown> = Promise.resolve()
  private inboxRecord: InboxRecord | undefined
  private readonly transactionClient: MysqlTransactionClient

  /**
   * @param connection the connection the transaction was begun on, which it holds until it ends
   * @param logger the persistence's logger, if it has one
   * @param operations the persistence's statements, run on the connection
   * @param messageName the message it was begun for, or `undefined` for a `bus.transaction()`
   * @param isDisposable whether to close the connection at the end rather than give it back to the pool, since the
   * session has settings of its own
   */
  constructor(
    private readonly connection: TransactionConnection,
    private readonly logger: Logger | undefined,
    private readonly operations: TransactionOperations,
    private readonly messageName?: string,
    private isDisposable = false
  ) {
    this.transactionClient = Object.freeze({
      query: this.runForHandler('query') as Queryable['query'],
      execute: this.runForHandler('execute') as Queryable['execute']
    })
  }

  /**
   * The client handlers query the transaction with, which rejects with `TransactionNotActive` once the bus has ended it
   * @throws TransactionNotActive if the transaction has been committed or rolled back
   */
  get client(): MysqlTransactionClient {
    this.assertActive('mysqlTransaction(ctx)')
    return this.transactionClient
  }

  getWorkflowState: PersistenceTransaction['getWorkflowState'] =
    async query => {
      this.assertActive('getWorkflowState')
      return this.inTurn(async () => this.operations.getWorkflowState(query))
    }

  // Methods, so that the bus can tell when something overrides the first on a transaction and not the second
  async saveWorkflowState(
    ...args: Parameters<PersistenceTransaction['saveWorkflowState']>
  ): Promise<void> {
    this.assertActive('saveWorkflowState')
    return this.inTurn(async () => this.operations.saveWorkflowState(...args))
  }

  async insertWorkflowState(
    ...args: Parameters<
      NonNullable<PersistenceTransaction['insertWorkflowState']>
    >
  ): Promise<void> {
    this.assertActive('insertWorkflowState')
    return this.inTurn(async () => this.operations.insertWorkflowState(...args))
  }

  async storeOutgoingMessages(
    ...args: Parameters<PersistenceTransaction['storeOutgoingMessages']>
  ): Promise<string[]> {
    this.assertActive('storeOutgoingMessages')
    return this.inTurn(async () =>
      this.operations.storeOutgoingMessages(...args)
    )
  }

  /**
   * When a transaction that recorded the message is rolled back, all but one of those that wait for it deadlock. If this is
   * the first thing the transaction does, as the bus does it, nothing is lost by beginning again, so it does.
   */
  async recordIncomingMessage(
    endpoint: string,
    messageId: string
  ): Promise<boolean> {
    this.assertActive('recordIncomingMessage')
    return this.inTurn(async isFirst => {
      while (true) {
        try {
          const record = await this.operations.recordIncomingMessage(
            endpoint,
            messageId
          )
          this.inboxRecord ??= record
          return record !== undefined
        } catch (error) {
          if (
            !isFirst ||
            !this.isActive ||
            !hasErrorNumber(error, ...ROLLBACK_ERRORS)
          ) {
            throw error
          }
        }
        this.logger?.debug(
          'Waited for another copy of the message and was interrupted by the database, so its transaction begins again',
          { messageName: this.messageName, messageId }
        )
        await run(this.connection, ROLLBACK)
        await begin(this.connection)
      }
    })
  }

  /**
   * Commits the transaction and gives its connection back to the pool
   * @throws TransactionRolledBack if the database had rolled it back, even if a handler caught the error
   * @throws TransactionEndedEarly if a statement of a handler had ended it
   * @throws TransactionStatementRefused if a statement of a handler would have ended it, even if the handler caught the error
   */
  async commit(): Promise<void> {
    await this.beginEnd('commit')
    if (this.endedBy) {
      await this.undo().catch((error: unknown) =>
        this.logger?.debug('Failed to roll back a transaction that has ended', {
          error: serializeError(error)
        })
      )
      throw this.endedBy
    }
    await this.end(COMMIT)
    this.logger?.debug('Committed transaction')
  }

  async rollback(): Promise<void> {
    await this.beginEnd('rollback')
    await this.undo()
    this.logger?.debug('Rolled back transaction')
  }

  private async beginEnd(statement: 'commit' | 'rollback'): Promise<void> {
    this.assertActive(statement)
    this.isActive = false
    await this.lastStatement
  }

  /**
   * Ends the transaction and gives its connection back to the pool, or closes the connection if ending it failed
   */
  private async end(statement: string): Promise<void> {
    try {
      await run(this.connection, statement)
    } catch (error) {
      this.connection.destroy()
      throw error
    }
    if (this.isDisposable) {
      this.connection.destroy()
    } else {
      this.connection.release()
    }
  }

  /**
   * Rolls the transaction back, and removes what a statement of a handler may have committed that would stop the retry
   */
  private async undo(): Promise<void> {
    let hasEnded = false
    try {
      await this.end(ROLLBACK)
      hasEnded = true
    } finally {
      if (this.mayBeCommitted && this.inboxRecord) {
        // After a lost connection, the server goes on with the statement it was running, which can commit later
        await this.forgetIncomingMessage(this.inboxRecord, !hasEnded)
      }
    }
  }

  /**
   * Removes the message's inbox record if it's still there after a rollback, or the retry would be skipped as already
   * handled, and the message lost. It never rejects.
   */
  private async forgetIncomingMessage(
    record: InboxRecord,
    mayStillCommit: boolean
  ): Promise<void> {
    const context = {
      messageName: this.messageName,
      messageId: record.messageId,
      help: "Don't run statements with mysqlTransaction(ctx) that begin or end a transaction, or that MySQL commits before, such as create table."
    }
    try {
      // On another connection, since this one may be lost, or have tables locked
      if (await this.operations.removeIncomingMessage(record, mayStillCommit)) {
        this.logger?.error(
          "A handler ended the bus' transaction, so what was written until then was kept although the message failed. The retry writes it again.",
          context
        )
      }
    } catch (error) {
      this.logger?.error(
        'A handler ran a statement that can commit the transaction of the bus, the message failed, and its inbox record could not be removed. If it was committed, the retry is skipped as already handled, and the message is lost.',
        { ...context, error: serializeError(error) }
      )
    }
  }

  private runForHandler(
    method: 'query' | 'execute'
  ): (...args: unknown[]) => Promise<unknown> {
    const runInTurn = async (...args: unknown[]): Promise<unknown> => {
      // A client kept after the transaction ended would run in another message's transaction
      this.assertActive(`mysqlTransaction(ctx).${method}`)
      const [statement] = args as [string | { sql: string }]
      const sql = typeof statement === 'string' ? statement : statement.sql
      const refused = TRANSACTION_STATEMENT.exec(sql)
      if (refused) {
        // The message fails even if the handler catches this, since it may have meant to undo what it wrote
        this.endedBy ??= new TransactionStatementRefused(refused[1])
        throw this.endedBy
      }
      const runStatement = async () => {
        try {
          return await (
            this.connection[method] as (...args: unknown[]) => Promise<unknown>
          )(...args)
        } catch (error) {
          // The driver adds the statement with the values in it, which can be those of the message
          if ((error as { sql?: unknown } | undefined)?.sql !== undefined) {
            Object.assign(error as object, { sql })
          }
          throw error
        }
      }
      return this.inTurn(async () =>
        NEVER_ENDS_TRANSACTION.test(sql)
          ? runStatement()
          : this.runWithSavepoint(runStatement)
      )
    }
    return (...args) => {
      const result = runInTurn(...args)
      const given = result.then(value => value)
      // One that isn't awaited is still reported as unhandled for its own error, but not for the one that the message fails
      // with anyway: that would end the process, even for a query that worked
      result.catch((error: unknown) => {
        if (error === this.endedBy) {
          given.catch(() => undefined)
        }
      })
      return given
    }
  }

  /**
   * Runs a statement that could end the transaction, and finds out whether it did, even if it failed
   */
  private async runWithSavepoint(
    runStatement: () => Promise<unknown>
  ): Promise<unknown> {
    await this.operations.setSavepoint()
    this.mayBeCommitted = true
    let result: unknown
    try {
      result = await runStatement()
    } catch (error) {
      await this.checkSavepoint(error)
      throw error
    }
    await this.checkSavepoint()
    if (this.endedBy) {
      throw this.endedBy
    }
    return result
  }

  /**
   * @param error what the statement failed with, if it did
   */
  private async checkSavepoint(error?: unknown): Promise<void> {
    let isThere: boolean
    try {
      isThere = await this.operations.releaseSavepoint()
    } catch (lostConnection) {
      this.noteRolledBack(error ?? lostConnection)
      return
    }
    if (isThere) {
      this.mayBeCommitted = false
    } else if (hasErrorNumber(error, ...ROLLBACK_ERRORS)) {
      this.noteRolledBack(error)
    } else {
      // Even if it failed, such as "create table" for one that exists, which commits before it fails
      this.endedBy ??= new TransactionEndedEarly(this.messageName)
      // It can have changed the session, such as by locking tables
      this.isDisposable = true
    }
  }

  /**
   * Runs statements once those before have finished, unless the transaction isn't open any more
   */
  private async inTurn<TResult>(
    statements: (isFirst: boolean) => Promise<TResult>
  ): Promise<TResult> {
    const result = this.lastStatement.then(async () => {
      if (this.endedBy) {
        throw this.endedBy
      }
      const isFirst = !this.hasRun
      this.hasRun = true
      try {
        return await statements(isFirst)
      } catch (error) {
        // A connection to a server that's now read-only is no use to others
        this.isDisposable ||= isReadOnlyError(error)
        await this.checkStillOpen(error)
        throw error
      }
    })
    this.lastStatement = result.catch(() => undefined)
    return result
  }

  /**
   * Asks whether the transaction is still open after something failed. Most errors only undo their own statement.
   */
  private async checkStillOpen(error: unknown): Promise<void> {
    if (this.endedBy) {
      return
    }
    const isOpen = await this.operations
      .isOpen()
      // The connection is lost, so the database rolls back
      .catch(() => false)
    if (!isOpen) {
      this.noteRolledBack(error)
    }
  }

  private noteRolledBack(error: unknown): void {
    this.endedBy ??= new TransactionRolledBack(
      TransactionRollbackReason.AbortedByDatabase,
      MYSQL_PERSISTENCE_NAME,
      error
    )
  }

  private assertActive(operation: string): void {
    if (!this.isActive) {
      throw new TransactionNotActive(
        operation,
        MYSQL_PERSISTENCE_NAME,
        TransactionNotActiveReason.Ended
      )
    }
  }
}
