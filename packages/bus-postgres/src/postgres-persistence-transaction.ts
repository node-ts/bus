import {
  Logger,
  PersistenceTransaction,
  serializeError,
  TransactionNotActive,
  TransactionNotActiveReason,
  TransactionRollbackReason,
  TransactionRolledBack
} from '@node-ts/bus-core'
import { PoolClient } from 'pg'
import { TransactionStatus, transactionStatusOf } from './postgres-connections'
import { hasErrorCode } from './postgres-sql'

/**
 * A record in the inbox that an endpoint handled a message
 */
export interface InboxRecord {
  endpoint: string
  messageId: string
  /**
   * When it was made, as Postgres writes it, since a `Date` has no microseconds. It tells the record apart from one that
   * another copy of the message made.
   */
  processedAt: string
}

/**
 * What a transaction does on its client, other than ending it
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
   * @returns whether the record was there
   */
  removeIncomingMessage(record: InboxRecord): Promise<boolean>

  /**
   * Removes a record on another connection, as the transaction's own may be lost
   */
  removeIncomingMessageElsewhere(record: InboxRecord): Promise<boolean>

  /**
   * Begins another transaction on the client, after a handler ended the one before. If a record was committed with that,
   * it's replaced by one of the new transaction.
   */
  beginAgain(record: InboxRecord | undefined): Promise<void>
}

/**
 * The client a handler gets from `postgresTransaction(ctx)`: only `query`, since the bus begins, commits and
 * releases the transaction itself
 */
export type PostgresTransactionClient = Pick<PoolClient, 'query'>

/**
 * The persistence the transaction belongs to, as errors name it
 */
export const POSTGRES_PERSISTENCE_NAME = 'PostgresPersistence'

/**
 * Postgres' read_only_sql_transaction error code
 */
const READ_ONLY = '25006'

const isPromise = (value: unknown): value is Promise<unknown> =>
  typeof (value as Partial<Promise<unknown>> | undefined)?.then === 'function'

/**
 * A transaction of `PostgresPersistence`, on a client checked out of its pool. Handlers query it through
 * `postgresTransaction(ctx)`. Internal: it isn't exported from the package.
 */
export class PostgresPersistenceTransaction implements PersistenceTransaction {
  private isActive = true
  private wasEndedEarly = false
  private hasBegunAgain = false
  /**
   * Why the connection can't be used by others, if it can't
   */
  private connectionError: Error | undefined
  private inboxRecord: InboxRecord | undefined
  private readonly transactionQueryClient: PostgresTransactionClient

  /**
   * @param transactionClient the client the transaction was begun on, which it holds until it ends
   * @param logger the persistence's logger, if it has one
   * @param operations the persistence's queries, run on the client
   * @param messageName the message it was begun for, or `undefined` for a `bus.transaction()`
   * @param beforeRelease called before the client is released or destroyed
   */
  constructor(
    private readonly transactionClient: PoolClient,
    private readonly logger: Logger | undefined,
    private readonly operations: TransactionOperations,
    private readonly messageName?: string,
    private readonly beforeRelease?: () => void
  ) {
    const query = (...args: unknown[]): unknown => {
      // A client kept after the transaction ended would run in another message's transaction
      this.assertActive('postgresTransaction(ctx).query')
      // Before each query too, since a handler that ended the transaction could have begun another by the end
      this.noteEndedEarly()
      const result = (
        this.transactionClient.query as (...queryArgs: unknown[]) => unknown
      ).apply(this.transactionClient, args)
      // What the handler gets rejects too, so a query that it doesn't await is still reported as unhandled
      return isPromise(result) ? this.noteFailure(result) : result
    }
    this.transactionQueryClient = Object.freeze({
      query: query as PoolClient['query']
    })
  }

  /**
   * The client handlers query the transaction with, whose `query` throws `TransactionNotActive` once the bus has ended it
   * @throws TransactionNotActive if the transaction has been committed or rolled back
   */
  get client(): PostgresTransactionClient {
    this.assertActive('postgresTransaction(ctx)')
    return this.transactionQueryClient
  }

  getWorkflowState: PersistenceTransaction['getWorkflowState'] =
    async query => {
      this.assertActive('getWorkflowState')
      return this.operations.getWorkflowState(query)
    }

  // Methods, so that the bus can tell when something overrides the first on a transaction and not the second
  async saveWorkflowState(
    ...args: Parameters<PersistenceTransaction['saveWorkflowState']>
  ): Promise<void> {
    this.assertActive('saveWorkflowState')
    return this.noteFailure(this.operations.saveWorkflowState(...args))
  }

  async insertWorkflowState(
    ...args: Parameters<
      NonNullable<PersistenceTransaction['insertWorkflowState']>
    >
  ): Promise<void> {
    this.assertActive('insertWorkflowState')
    return this.noteFailure(this.operations.insertWorkflowState(...args))
  }

  /**
   * Stores messages, which the bus does once its handlers are done. If one of them ended the transaction, that's in another,
   * or the messages would be sent even if the message then fails.
   */
  async storeOutgoingMessages(
    ...args: Parameters<PersistenceTransaction['storeOutgoingMessages']>
  ): Promise<string[]> {
    this.assertActive('storeOutgoingMessages')
    this.noteEndedEarly()
    if (
      transactionStatusOf(this.transactionClient) === TransactionStatus.None
    ) {
      this.hasBegunAgain = true
      await this.operations.beginAgain(this.inboxRecord)
    }
    return this.noteFailure(this.operations.storeOutgoingMessages(...args))
  }

  async recordIncomingMessage(
    ...args: Parameters<PersistenceTransaction['recordIncomingMessage']>
  ): Promise<boolean> {
    this.assertActive('recordIncomingMessage')
    this.inboxRecord = await this.noteFailure(
      this.operations.recordIncomingMessage(...args)
    )
    return this.inboxRecord !== undefined
  }

  /**
   * Commits the transaction and returns its client to the pool
   * @throws TransactionRolledBack if Postgres rolled it back instead, because a statement in it failed
   */
  async commit(): Promise<void> {
    const command = await this.end('commit')
    // Once a statement fails, Postgres answers commit with a rollback, without an error
    if (command !== 'COMMIT') {
      throw new TransactionRolledBack(
        TransactionRollbackReason.StatementFailed,
        POSTGRES_PERSISTENCE_NAME
      )
    }
    this.logger?.debug('Committed transaction')
  }

  async rollback(): Promise<void> {
    await this.end('rollback')
    this.logger?.debug('Rolled back transaction')
  }

  /**
   * Ends the transaction and returns its client to the pool, or destroys the client if ending it failed, since the
   * connection may be broken.
   *
   * If it's rolled back, but a handler had committed it, the message's inbox record was kept. That's removed, or the
   * retry would be skipped as already handled, and the message lost.
   * @returns the command Postgres reports it ran
   */
  private async end(statement: 'commit' | 'rollback'): Promise<string> {
    this.assertActive(statement)
    this.noteEndedEarly()
    this.isActive = false
    let command: string | undefined
    try {
      command = (await this.transactionClient.query(statement)).command
      // Asked after every rollback, as it also finds an early commit that the client's status didn't show
      if (
        command !== 'COMMIT' &&
        this.inboxRecord &&
        (await this.operations.removeIncomingMessage(this.inboxRecord))
      ) {
        this.wasEndedEarly = true
      }
    } catch (error) {
      this.release(error as Error)
      // Without an answer to a commit, everything that a handler didn't commit itself may have been kept as well. If that
      // was in a transaction begun again, the record it replaced is only there if it wasn't kept.
      const isAllKept =
        statement === 'commit' && command === undefined && !this.hasBegunAgain
      if (this.wasEndedEarly && this.inboxRecord && !isAllKept) {
        await this.forgetIncomingMessage(this.inboxRecord)
      }
      throw error
    } finally {
      this.logIfEndedEarly()
    }
    this.release(this.connectionError)
    return command
  }

  /**
   * Removes the inbox record that a handler committed, when that can't be done on the transaction's own connection. It never
   * rejects.
   */
  private async forgetIncomingMessage(record: InboxRecord): Promise<void> {
    try {
      await this.operations.removeIncomingMessageElsewhere(record)
    } catch (error) {
      this.logger?.error(
        "A handler ended the bus' transaction, the message failed, and its inbox record could not be removed. The retry is skipped as already handled, so the message may be lost.",
        {
          messageName: this.messageName,
          messageId: record.messageId,
          error: serializeError(error)
        }
      )
    }
  }

  /**
   * @param error why the client is destroyed, if it is
   */
  private release(error?: Error): void {
    this.beforeRelease?.()
    if (error) {
      this.transactionClient.release(error)
    } else {
      this.transactionClient.release()
    }
  }

  /**
   * Notes that the server is read-only if a statement fails with that. A server that was the primary before a failover may
   * take connections again, so this one has to be closed for the pool to find the new primary.
   */
  private async noteFailure<TResult>(
    result: Promise<TResult>
  ): Promise<TResult> {
    try {
      return await result
    } catch (error) {
      if (hasErrorCode(error, READ_ONLY)) {
        this.connectionError ??= error as Error
      }
      throw error
    }
  }

  private noteEndedEarly(): void {
    this.wasEndedEarly ||=
      transactionStatusOf(this.transactionClient) === TransactionStatus.None
  }

  private logIfEndedEarly(): void {
    if (this.wasEndedEarly) {
      this.logger?.error(
        "The bus' transaction was ended before the bus did so, so what a handler wrote and the messages it sent weren't committed together",
        {
          messageName: this.messageName,
          messageId: this.inboxRecord?.messageId,
          consequences:
            "What was written until then was committed, or dropped by a rollback, on its own. If a handler fails after that, its writes stay, and the retry makes them again. If the process stops or another copy of the message arrives before its handlers finish, or the connection is lost while the statement that commits runs, the message and those it sends can be lost. If the work of bus.transaction() fails, its writes stay and its messages aren't sent.",
          help: "Don't run begin, commit or rollback with postgresTransaction(ctx), or an ORM's own transaction() that does. From 3.0 this is an error that fails the message. See https://node-ts.github.io/bus/guide/outbox-orms#a-transaction-of-its-own"
        }
      )
    }
  }

  private assertActive(operation: string): void {
    if (!this.isActive) {
      throw new TransactionNotActive(
        operation,
        POSTGRES_PERSISTENCE_NAME,
        TransactionNotActiveReason.Ended
      )
    }
  }
}
