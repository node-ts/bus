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
import { TransactionEndedEarly, TransactionStatementRefused } from './error'
import { findTransactionStatement } from './find-transaction-statement'
import { TransactionStatus, transactionStatusOf } from './postgres-connections'
import { InboxRecord } from './postgres-inbox'
import { hasErrorCode } from './postgres-sql'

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
   * Removes a record that was committed
   * @param hasReleasedClient whether to do so on any connection of the pool, since the transaction's own is released
   * @returns whether the record was there
   */
  removeIncomingMessage(
    record: InboxRecord,
    hasReleasedClient: boolean
  ): Promise<boolean>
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

/**
 * As long as a timer can wait
 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

const isPromise = (value: unknown): value is Promise<unknown> =>
  typeof (value as Partial<Promise<unknown>> | undefined)?.then === 'function'

/**
 * What `pg` takes as a statement other than text: one with values or a name, or an object that sends itself, such as a
 * cursor, or a stream that has a cursor
 */
interface StatementObject {
  text?: unknown
  cursor?: { text?: unknown }
  submit?: unknown
  callback?: unknown
}

/**
 * A transaction of `PostgresPersistence`, on a client checked out of its pool. Handlers query it through
 * `postgresTransaction(ctx)`. Internal: it isn't exported from the package.
 *
 * What plainly begins or ends the transaction is refused. Some text can't be read for certain, and an object can send
 * anything, so whether the transaction is still open is also known from the last answer of the server. After either,
 * nothing more runs, and the message fails, also if a handler catches the error.
 */
export class PostgresPersistenceTransaction implements PersistenceTransaction {
  private isActive = true
  /**
   * Set once a handler has ended the transaction, or tried to
   */
  private failure:
    TransactionEndedEarly | TransactionStatementRefused | undefined
  /**
   * Whether a statement ran that may have committed the transaction. The client's status doesn't always show it: a `pg`
   * before 8.21 has none, and a second transaction can be open.
   */
  private mayBeCommitted = false
  /**
   * Why the connection can't be used by others, if it can't
   */
  private connectionError: Error | undefined
  private inboxRecord: InboxRecord | undefined
  /**
   * Removes the inbox record that a handler committed, and never rejects
   */
  private removal: Promise<void> | undefined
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
      this.noteEndedEarly()
      const [statement] = args
      const { text, cursor, submit, callback } = Object(
        statement
      ) as StatementObject
      const { found, isUnclear } = findTransactionStatement(
        text ?? cursor?.text ?? statement
      )
      if (found) {
        this.failure ??= new TransactionStatementRefused(found)
      }
      if (this.failure) {
        // As pg does, only return a promise if there's no other way to get the result
        if (submit || callback || args.some(arg => typeof arg === 'function')) {
          throw this.failure
        }
        return this.give(Promise.reject(this.failure))
      }
      this.mayBeCommitted ||= isUnclear || submit !== undefined
      const result = (
        this.transactionClient.query as (...queryArgs: unknown[]) => unknown
      ).apply(
        this.transactionClient,
        args.map(arg => this.followCallback(arg))
      )
      return isPromise(result) ? this.give(this.follow(result)) : result
    }
    this.transactionQueryClient = Object.freeze({
      query: query as PoolClient['query']
    })
    // Whenever the client has nothing left to run, whatever way it was sent
    transactionClient.on('drain', this.noteEndedEarly)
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
      this.assertOpen('getWorkflowState')
      return this.operations.getWorkflowState(query)
    }

  // Methods, so that the bus can tell when something overrides the first on a transaction and not the second
  async saveWorkflowState(
    ...args: Parameters<PersistenceTransaction['saveWorkflowState']>
  ): Promise<void> {
    this.assertOpen('saveWorkflowState')
    return this.follow(this.operations.saveWorkflowState(...args))
  }

  async insertWorkflowState(
    ...args: Parameters<
      NonNullable<PersistenceTransaction['insertWorkflowState']>
    >
  ): Promise<void> {
    this.assertOpen('insertWorkflowState')
    return this.follow(this.operations.insertWorkflowState(...args))
  }

  async storeOutgoingMessages(
    ...args: Parameters<PersistenceTransaction['storeOutgoingMessages']>
  ): Promise<string[]> {
    await this.waitForStatus()
    this.assertOpen('storeOutgoingMessages')
    return this.follow(this.operations.storeOutgoingMessages(...args))
  }

  async recordIncomingMessage(
    ...args: Parameters<PersistenceTransaction['recordIncomingMessage']>
  ): Promise<boolean> {
    this.assertOpen('recordIncomingMessage')
    this.inboxRecord = await this.follow(
      this.operations.recordIncomingMessage(...args)
    )
    return this.inboxRecord !== undefined
  }

  /**
   * Commits the transaction and returns its client to the pool
   * @throws TransactionRolledBack if Postgres rolled it back instead, because a statement in it failed
   * @throws TransactionEndedEarly if a statement of a handler had ended it
   * @throws TransactionStatementRefused if a statement of a handler would have ended it, even if the handler caught the error
   */
  async commit(): Promise<void> {
    await this.waitForStatus()
    this.assertActive('commit')
    if (this.failure) {
      // A lost connection is logged already
      await this.rollback().catch(() => undefined)
      throw this.failure
    }
    // Once a statement fails, Postgres answers commit with a rollback, without an error
    if ((await this.end('commit')) !== 'COMMIT') {
      throw new TransactionRolledBack(
        TransactionRollbackReason.StatementFailed,
        POSTGRES_PERSISTENCE_NAME
      )
    }
    this.logger?.debug('Committed transaction')
  }

  async rollback(): Promise<void> {
    this.assertActive('rollback')
    await this.end('rollback')
    this.logger?.debug('Rolled back transaction')
  }

  /**
   * Ends the transaction and returns its client to the pool, or destroys the client if ending it failed, since the
   * connection may be broken
   * @returns the command Postgres reports it ran
   */
  private async end(statement: 'commit' | 'rollback'): Promise<string> {
    this.isActive = false
    await this.removal
    let command: string
    try {
      command = (await this.transactionClient.query(statement)).command
    } catch (error) {
      this.release(error as Error)
      // A commit of the bus that failed may have been kept, and the retry is then rightly skipped
      if (statement === 'rollback') {
        await this.removeKeptRecord(error)
      } else {
        this.logMayBeLost(error)
      }
      throw error
    }
    this.release(this.connectionError)
    if (command !== 'COMMIT') {
      await this.removeKeptRecord()
    }
    return command
  }

  /**
   * After a rollback, removes the inbox record if a handler may have committed it. It never rejects.
   * @param rollbackError what the rollback failed with, if it did. The server can then still be running a statement of the
   * handler, and commit later, so a record that isn't there may still come.
   */
  private async removeKeptRecord(rollbackError?: unknown): Promise<void> {
    if (!this.mayBeCommitted) {
      return
    }
    let error = rollbackError
    try {
      await this.removeInboxRecord(true)
    } catch (removalError) {
      error = removalError
    }
    if (error) {
      this.logMayBeLost(error)
    }
  }

  private logMayBeLost(error: unknown): void {
    if (this.mayBeCommitted && this.inboxRecord) {
      this.logger?.error(
        "A handler ran a statement that may commit the bus' transaction, the message failed, and the bus couldn't find out whether it was committed. If it was, the retry is skipped as already handled, and the message is lost.",
        {
          messageName: this.messageName,
          messageId: this.inboxRecord.messageId,
          help: new TransactionEndedEarly().help,
          error: serializeError(error)
        }
      )
    }
  }

  /**
   * Removes the message's inbox record if a handler has committed it, or the retry would be skipped as already handled, and
   * the message lost
   */
  private async removeInboxRecord(hasReleasedClient: boolean): Promise<void> {
    const record = this.inboxRecord
    if (
      record &&
      (await this.operations.removeIncomingMessage(
        record,
        hasReleasedClient
      )) &&
      // On the client, another transaction can be open by then, which is rolled back with the removal
      (hasReleasedClient ||
        transactionStatusOf(this.transactionClient) === TransactionStatus.None)
    ) {
      this.inboxRecord = undefined
      this.logger?.error(
        "A handler ended the bus' transaction, so what was written until then was kept although the message failed. The retry writes it again.",
        {
          messageName: this.messageName,
          messageId: record.messageId,
          help: new TransactionEndedEarly().help
        }
      )
    }
  }

  /**
   * @param error why the client is destroyed, if it is
   */
  private release(error?: Error): void {
    this.transactionClient.removeListener('drain', this.noteEndedEarly)
    this.beforeRelease?.()
    if (error) {
      this.transactionClient.release(error)
    } else {
      this.transactionClient.release()
    }
  }

  /**
   * Gives a handler the result of a query. If it isn't awaited, its own error is still reported as unhandled, but not the
   * one that the message fails with anyway: that would end the process, even for a query that worked.
   */
  private give(result: Promise<unknown>): Promise<unknown> {
    const given = result.then(value => value)
    result.catch((error: unknown) => {
      if (error === this.failure) {
        given.catch(() => undefined)
      }
    })
    return given
  }

  /**
   * Waits for a statement, and notes whether it ended the transaction, or failed as the server is read-only. A server that
   * was the primary before a failover may take connections again, so this one has to be closed for the pool to find the new
   * primary.
   * @throws TransactionEndedEarly if the statement worked, but ended the transaction
   */
  private async follow<TResult>(result: Promise<TResult>): Promise<TResult> {
    const [outcome] = await Promise.allSettled([result])
    if (outcome.status === 'rejected') {
      await this.followFailure(outcome.reason)
      if (hasErrorCode(outcome.reason, READ_ONLY)) {
        this.connectionError ??= outcome.reason as Error
      }
      throw outcome.reason
    }
    this.noteEndedEarly()
    await this.removal
    if (this.failure) {
      throw this.failure
    }
    return outcome.value
  }

  /**
   * Has a callback that gets an error wait as `follow` does, so that nothing it runs next is committed by itself
   */
  private followCallback(argument: unknown): unknown {
    if (typeof argument !== 'function') {
      return argument
    }
    const callback = argument as (...results: unknown[]) => void
    return (...results: unknown[]) => {
      if (results[0]) {
        // It never rejects, unless the callback throws, which should be as visible as it is without the bus
        void this.followFailure(results[0]).then(() => callback(...results))
      } else {
        callback(...results)
      }
    }
  }

  /**
   * After a statement failed, sees to it that nothing the handler runs next is committed by itself
   */
  private async followFailure(error: unknown): Promise<void> {
    if (!this.isActive || !this.mayBeCommitted) {
      return
    }
    const client = this.transactionClient as { readyForQuery?: boolean }
    if ((error as { severity?: unknown } | undefined)?.severity) {
      // The server's answer, which the status follows at once
      await this.waitForStatus()
    } else if (client.readyForQuery === false) {
      // Such as with `query_timeout`: the server may still be running the statement, which the handler shouldn't wait for.
      // If that ends the transaction, what comes next runs in another. If not, this `begin` does nothing.
      const options = { query_timeout: MAX_TIMEOUT_MS }
      this.transactionClient.query({ text: '', ...options }, () =>
        this.noteEndedEarly()
      )
      this.transactionClient.query({ text: 'begin', ...options }, () => {})
    }
  }

  /**
   * Notes whether the transaction has ended, without asking the server. If so, the inbox record is removed straight away,
   * while the connection works.
   */
  private readonly noteEndedEarly = (): void => {
    if (
      this.isActive &&
      !this.removal &&
      transactionStatusOf(this.transactionClient) === TransactionStatus.None
    ) {
      this.failure ??= new TransactionEndedEarly(this.messageName)
      this.mayBeCommitted = true
      // If it fails, it's tried again at the end
      this.removal = this.removeInboxRecord(false).catch(() => undefined)
    }
  }

  /**
   * Waits until the client knows whether the transaction is open. After a statement that failed, it has the error first, so
   * an empty query waits for what follows. Otherwise it knows already.
   */
  private async waitForStatus(): Promise<void> {
    const client = this.transactionClient as { readyForQuery?: boolean }
    if (this.isActive && client.readyForQuery === false) {
      await this.transactionClient.query('').catch(() => undefined)
    }
    this.noteEndedEarly()
    await this.removal
  }

  private assertOpen(operation: string): void {
    this.assertActive(operation)
    this.noteEndedEarly()
    if (this.failure) {
      throw this.failure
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
