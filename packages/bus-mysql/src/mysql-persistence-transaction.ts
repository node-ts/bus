import {
  Logger,
  PersistenceTransaction,
  serializeError,
  TransactionNotActive,
  TransactionNotActiveReason,
  TransactionRollbackReason,
  TransactionRolledBack
} from '@node-ts/bus-core'
import { PoolConnection, ResultSetHeader } from 'mysql2/promise'
import { TransactionEndedEarly, TransactionStatementRefused } from './error'
import { InboxRecord } from './mysql-inbox'
import {
  begin,
  ErrorNumber,
  hasErrorNumber,
  isInTransaction,
  MYSQL_PERSISTENCE_NAME,
  Queryable,
  run
} from './mysql-sql'

/**
 * What a transaction does on its connection, other than ending it
 */
export interface TransactionOperations extends Pick<
  PersistenceTransaction,
  'getWorkflowState' | 'saveWorkflowState' | 'storeOutgoingMessages'
> {
  /**
   * @returns the record, or `undefined` if the endpoint had already handled the message
   */
  recordIncomingMessage(
    endpoint: string,
    messageId: string
  ): Promise<InboxRecord | undefined>

  /**
   * @returns whether the record was there
   */
  removeIncomingMessage(record: InboxRecord): Promise<boolean>

  /**
   * Asks the server whether the transaction is still open
   * @throws the error of the driver if the connection is lost
   */
  isOpen(): Promise<boolean>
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
 * Finds a statement that begins or ends a transaction. MySQL commits the open one when another begins. Going back to a
 * savepoint doesn't end it.
 */
const TRANSACTION_STATEMENT =
  /^\s*(begin|start\s+transaction|commit|rollback(?!\s+(?:work\s+)?to\b))\b/i

/**
 * The errors with which the server rolls the whole transaction back, or may, depending on its settings
 */
const ROLLBACK_ERRORS = [ErrorNumber.Deadlock, ErrorNumber.LockWaitTimeout]

/**
 * Whether something in the result of a statement says that no transaction is open. Rows say nothing, and a procedure or
 * several statements return a list.
 */
const saysEnded = (result: unknown): boolean =>
  (Array.isArray(result) ? result : [result]).some(
    (header: Partial<ResultSetHeader> | undefined) =>
      typeof header?.serverStatus === 'number' &&
      typeof header.affectedRows === 'number' &&
      !isInTransaction(header as ResultSetHeader)
  )

/**
 * A transaction of `MysqlPersistence`, on a connection taken out of its pool. Handlers query it through
 * `mysqlTransaction(ctx)`. Internal: it isn't exported from the package.
 *
 * After a deadlock, the server has rolled the transaction back, and the connection runs whatever comes next by itself,
 * committing each statement. So statements run one at a time, and none runs once the transaction isn't open any more.
 */
export class MysqlPersistenceTransaction implements PersistenceTransaction {
  private isActive = true
  private hasRun = false
  /**
   * Why the transaction isn't open any more, although the bus hasn't ended it
   */
  private endedBy: Error | undefined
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
    private readonly isDisposable = false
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

  saveWorkflowState: PersistenceTransaction['saveWorkflowState'] =
    async workflowState => {
      this.assertActive('saveWorkflowState')
      return this.inTurn(async () =>
        this.operations.saveWorkflowState(workflowState)
      )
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
        await run(this.connection, 'rollback')
        await begin(this.connection)
      }
    })
  }

  /**
   * Commits the transaction and gives its connection back to the pool
   * @throws TransactionRolledBack if the database had rolled it back, even if a handler caught the error
   * @throws TransactionEndedEarly if a statement of a handler had ended it
   */
  async commit(): Promise<void> {
    await this.beginEnd('commit')
    if (this.endedBy) {
      await this.end('rollback').catch((error: unknown) =>
        this.logger?.debug('Failed to roll back a transaction that has ended', {
          error: serializeError(error)
        })
      )
      throw this.endedBy
    }
    await this.end('commit')
    this.logger?.debug('Committed transaction')
  }

  async rollback(): Promise<void> {
    await this.beginEnd('rollback')
    await this.end('rollback')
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
  private async end(statement: 'commit' | 'rollback'): Promise<void> {
    try {
      await run(this.connection, statement)
      if (statement === 'rollback') {
        await this.forgetIncomingMessage()
      }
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
   * Removes the message's inbox record if it's still there after a rollback, or the retry would be skipped as already
   * handled, and the message lost
   */
  private async forgetIncomingMessage(): Promise<void> {
    if (
      this.inboxRecord &&
      (await this.operations.removeIncomingMessage(this.inboxRecord))
    ) {
      this.logger?.error(
        "A handler ended the bus' transaction, so what was written until then was kept although the message failed. The retry writes it again.",
        {
          messageName: this.messageName,
          help: "Don't run statements with mysqlTransaction(ctx) that begin or end a transaction, or that MySQL commits before, such as create table."
        }
      )
    }
  }

  private runForHandler(
    method: 'query' | 'execute'
  ): (...args: unknown[]) => Promise<unknown> {
    return async (...args) => {
      // A client kept after the transaction ended would run in another message's transaction
      this.assertActive(`mysqlTransaction(ctx).${method}`)
      const [statement] = args as [string | { sql: string }]
      const sql = typeof statement === 'string' ? statement : statement.sql
      const refused = TRANSACTION_STATEMENT.exec(sql)
      if (refused) {
        throw new TransactionStatementRefused(refused[1])
      }
      return this.inTurn(async () => {
        let result: unknown
        try {
          result = await (
            this.connection[method] as (
              ...args: unknown[]
            ) => Promise<unknown[]>
          )(...args)
        } catch (error) {
          // The driver adds the statement with the values in it, which can be those of the message
          if ((error as { sql?: unknown } | undefined)?.sql !== undefined) {
            Object.assign(error as object, { sql })
          }
          throw error
        }
        if (Array.isArray(result) && saysEnded(result[0])) {
          throw this.noteEnded(new TransactionEndedEarly(this.messageName))
        }
        return result
      })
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
    try {
      if (await this.operations.isOpen()) {
        return
      }
    } catch {
      // The connection is lost, so the database rolls back
      this.noteRolledBack(error)
      return
    }
    if (hasErrorNumber(error, ...ROLLBACK_ERRORS)) {
      this.noteRolledBack(error)
    } else {
      // Such as "create table" for one that exists, which commits before it fails
      this.noteEnded(new TransactionEndedEarly(this.messageName))
    }
  }

  private noteRolledBack(error: unknown): void {
    this.noteEnded(
      new TransactionRolledBack(
        TransactionRollbackReason.AbortedByDatabase,
        MYSQL_PERSISTENCE_NAME,
        error
      )
    )
  }

  private noteEnded(error: Error): Error {
    this.endedBy = error
    return error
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
