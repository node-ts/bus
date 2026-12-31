import { Logger } from '@node-ts/bus-core'
import {
  CustomTypesConfig,
  Pool,
  PoolClient,
  QueryResult,
  QueryResultRow
} from 'pg'
import { logLostTransaction, Queryable } from './postgres-sql'

/**
 * The object ids that Postgres gives the types the bus reads, other than text
 */
enum TypeId {
  Boolean = 16,
  BigInt = 20,
  Integer = 23,
  Json = 114,
  Jsonb = 3802
}

const PARSERS = new Map<number, (text: string) => unknown>([
  [TypeId.Boolean, text => text === 't'],
  [TypeId.BigInt, Number],
  [TypeId.Integer, Number],
  [TypeId.Json, text => JSON.parse(text) as unknown],
  [TypeId.Jsonb, text => JSON.parse(text) as unknown]
])

/**
 * Reads what the statements of the bus return, whatever parsers the application has set on `pg` or its pool. Any other
 * type is read as text, so a statement that returns a time converts it.
 */
const TYPES = {
  getTypeParser: (oid: number) => PARSERS.get(oid) ?? String
} as CustomTypesConfig

/**
 * Whether a client has a transaction open, as Postgres said with its last answer. It isn't asked again.
 */
export enum TransactionStatus {
  None = 'I',
  Open = 'T',
  Failed = 'E'
}

/**
 * Gets whether a client has a transaction open
 * @returns undefined if it isn't known. An older `pg` than 8.21 has no `getTransactionStatus`, and with `pg-native` it
 * throws if that has none.
 */
export const transactionStatusOf = (
  client: Partial<PoolClient>
): TransactionStatus | undefined => {
  try {
    return (client.getTransactionStatus?.() ?? undefined) as
      TransactionStatus | undefined
  } catch {
    return undefined
  }
}

/**
 * Runs the statements of the bus on a client that's checked out of a pool
 */
export const queryableOf = (client: Pick<PoolClient, 'query'>): Queryable => ({
  query: async <TRow extends QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<TRow>> =>
    client.query<TRow>({ text, values, types: TYPES })
})

/**
 * A client checked out of a pool, which is listened to for errors until it's released
 */
export interface CheckedOutClient {
  client: PoolClient
  /**
   * Removes the error listener, to call just before the client is released
   */
  stopListening: () => void
}

/**
 * Checks a client out of a pool, listening for errors of its connection while it's held. The pool stops listening as it
 * hands a client over, and without a listener an error ends the process. The listener is added in the pool's callback,
 * since the connection can fail before anything awaiting the pool runs again.
 */
const checkOut = (
  pool: Pool,
  onError: (error: Error) => void
): Promise<CheckedOutClient> =>
  new Promise((resolve, reject) => {
    pool.connect((connectError, client) => {
      if (!client) {
        reject(connectError)
        return
      }
      client.on('error', onError)
      resolve({
        client,
        stopListening: () => {
          client.removeListener('error', onError)
        }
      })
    })
  })

/**
 * The pool of an adapter, which it either made or was given. The application can use one it gave for its own queries.
 */
export class PostgresConnections implements Queryable {
  private hasWarnedOfUse = false

  /**
   * @param pool the pool
   * @param logger returns the adapter's logger, which it doesn't have until it's prepared
   */
  constructor(
    readonly pool: Pool,
    private readonly logger: () => Logger | undefined
  ) {}

  /**
   * Runs a statement on a connection of the pool. If it fails, the connection is closed, as `pool.query()` does.
   */
  async query<TRow extends QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<TRow>> {
    // The statement fails too if the connection is lost, so there's nothing to log
    const { client, stopListening } = await this.checkOutClean(() => undefined)
    let result: QueryResult<TRow>
    try {
      result = await queryableOf(client).query<TRow>(text, values)
    } catch (error) {
      stopListening()
      client.release(error as Error)
      throw error
    }
    stopListening()
    client.release()
    return result
  }

  /**
   * Checks a client out for a transaction. The first error of its connection is logged, as nothing may be waiting for an
   * answer.
   */
  async checkOutForTransaction(): Promise<CheckedOutClient> {
    let isLogged = false
    return this.checkOutClean(error => {
      // A lost connection can emit more than one error
      if (!isLogged) {
        isLogged = true
        logLostTransaction(this.logger(), error)
      }
    })
  }

  /**
   * Checks a client out, and rolls back a transaction that something else left open on it. In that, statements would read old
   * rows, and what they write would be lost, without an error. `pg` knows it from the last answer, so it costs nothing to
   * ask.
   *
   * With a single connection, a transaction that the application runs with `pool.query()` works, as do tests that run in one,
   * so it's left as it is.
   */
  private async checkOutClean(
    onError: (error: Error) => void
  ): Promise<CheckedOutClient> {
    const checkedOut = await checkOut(this.pool, onError)
    const { client, stopListening } = checkedOut
    const status = transactionStatusOf(client)
    if (
      status === TransactionStatus.Open ||
      status === TransactionStatus.Failed
    ) {
      if (!this.hasMoreConnections()) {
        this.warnOfUse()
        return checkedOut
      }
      // It may still be ending, if its client was released before that was awaited
      this.logger()?.warn(
        'Something that shares the pool of the bus may have left a transaction open on a connection, so the bus rolled it back.',
        {
          help: 'Commit or roll back every transaction, and await that, before you release its client, also when it fails. Never begin one with pool.query().'
        }
      )
      try {
        await client.query('rollback')
      } catch (error) {
        stopListening()
        client.release(error as Error)
        throw error
      }
    }
    return checkedOut
  }

  /**
   * Whether the pool is known to have more than one connection. One that isn't of `pg` may not say.
   */
  private hasMoreConnections(): boolean {
    return Number((this.pool as Partial<Pool>).options?.max) > 1
  }

  /**
   * Warns once, since a test that runs in a transaction would give a warning for each statement
   */
  private warnOfUse(): void {
    if (!this.hasWarnedOfUse) {
      this.hasWarnedOfUse = true
      this.logger()?.warn(
        "Something that shares the pool of the bus may have left a transaction open, so what the bus writes is only kept if that's committed. The bus doesn't roll it back, as the pool isn't known to have more than one connection. This is only logged once.",
        {
          help: 'You can ignore this for a test that runs in a transaction. Otherwise commit or roll back every transaction, and await that, before you release its client, also when it fails.'
        }
      )
    }
  }
}
