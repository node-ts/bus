import { Logger, serializeError } from '@node-ts/bus-core'
import {
  Client,
  DatabaseError,
  escapeIdentifier,
  Pool,
  PoolClient,
  PoolConfig,
  QueryResult
} from 'pg'
import { InvalidSchemaName } from './error'
import { explainError } from './explain-error'

/**
 * Stands for the role the service runs as in the grants of the runtime permissions
 */
export const RUNTIME_ROLE = '<runtime_role>'

/**
 * Postgres error codes raised when two processes create the same object at once: a unique
 * violation on a system catalog, duplicate_table, duplicate_schema and duplicate_object (the
 * row type of a table)
 */
const DUPLICATE_OBJECT_ERROR_CODES = new Set([
  '23505',
  '42P07',
  '42P06',
  '42710'
])

/**
 * Postgres' undefined_table error code
 */
const UNDEFINED_TABLE_ERROR_CODE = '42P01'

/**
 * Runs queries on the pool, or on a client checked out of it, such as one in a transaction
 */
export type Queryable = Pick<Pool | PoolClient, 'query'>

/**
 * Runs a statement that writes rows holding messages or workflow state. Its error is logged, so what Postgres quotes
 * from the row is removed. What's left has the constraint and table that refused it.
 */
export const queryStoredData = async (
  postgres: Queryable,
  sql: string,
  values: unknown[]
): Promise<QueryResult> => {
  try {
    return await postgres.query(sql, values)
  } catch (error) {
    const quoting = error as Partial<DatabaseError>
    delete quoting.detail
    delete quoting.where
    throw error
  }
}

/**
 * Throws if the schema name can't be used as a postgres identifier
 * @throws InvalidSchemaName
 */
export const assertValidSchemaName = (schemaName: string): void => {
  if (
    typeof schemaName !== 'string' ||
    schemaName.length === 0 ||
    schemaName.includes('\0')
  ) {
    throw new InvalidSchemaName(schemaName)
  }
}

/**
 * Quotes a schema and the name of a table, index or other relation in it for use in SQL
 * @example qualifyName('workflows', 'inbox') => '"workflows"."inbox"'
 */
export const qualifyName = (schemaName: string, name: string): string =>
  `${escapeIdentifier(schemaName)}.${escapeIdentifier(name)}`

/**
 * The names that tables with these indexes take in their schema. Tables and indexes share one set of names there, and
 * Postgres names the index of each table's primary key itself.
 * @example relationNames(['inbox'], ['inbox_idx']) => ['inbox', 'inbox_pkey', 'inbox_idx']
 */
export const relationNames = (
  tables: string[],
  indexes: string[]
): string[] => [
  ...tables.flatMap(table => [table, `${table}_pkey`]),
  ...indexes
]

/**
 * Whether an error is postgres reporting an error code
 */
export const hasErrorCode = (error: unknown, code: string): boolean =>
  (error as { code?: unknown } | undefined)?.code === code

/**
 * Whether an error is postgres reporting that a table doesn't exist
 */
export const isUndefinedTableError = (error: unknown): boolean =>
  hasErrorCode(error, UNDEFINED_TABLE_ERROR_CODE)

/**
 * Whether an error is postgres reporting that an object being created already exists
 */
export const isDuplicateObjectError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | undefined)?.code
  return typeof code === 'string' && DUPLICATE_OBJECT_ERROR_CODES.has(code)
}

/**
 * Runs a statement that creates a database object if it's missing. Checking for the object and creating it isn't
 * atomic, so when another process creates it at the same time, postgres fails with a duplicate error once that
 * process commits. The object exists by then, so the error is ignored.
 */
export const createIfMissing = async (
  postgres: Queryable,
  logger: Logger,
  sql: string
): Promise<void> => {
  try {
    await postgres.query(sql)
  } catch (error) {
    if (!isDuplicateObjectError(error)) {
      throw error
    }
    logger.debug('Object was created at the same time by another process', {
      sql
    })
  }
}

/**
 * The codes Postgres gives its own errors, unlike those of Node.js, such as `EPIPE`
 */
const SQL_STATE = /^[0-9FHPX][0-9A-Z]{4}$/

/**
 * The Postgres errors that refuse a connection: connection exceptions, a wrong user or password, a missing database, too
 * many connections, and a server that's starting up or shutting down
 */
const CONNECTION_REFUSED_SQL_STATE = /^(08|28|3D|53300|57P)/

/**
 * Whether an error is Postgres answering a statement, rather than one of connecting
 */
export const isStatementError = (error: unknown): boolean => {
  const { code } = (error ?? {}) as { code?: unknown }
  return (
    typeof code === 'string' &&
    SQL_STATE.test(code) &&
    !CONNECTION_REFUSED_SQL_STATE.test(code)
  )
}

/**
 * The host and port a pool connects to
 * @returns undefined if its settings can't be read, such as when the connection string isn't a valid URL
 */
const addressOf = (options: PoolConfig): string | undefined => {
  const settings: PoolConfig = { ...options }
  delete settings.stream
  try {
    // Reads the settings as the pool's own clients do, defaults and PG* variables included. It never connects.
    const { host, port } = new Client(settings)
    return host.includes('@') ? undefined : `${host}:${port}`
  } catch {
    return undefined
  }
}

/**
 * Whether a connection string can't be read as it was meant, because of a character in the password that has to be
 * percent-encoded. With a password such as `123/x`, the URL ends at the slash, and what's before it would be the port.
 */
const isMisread = ({ connectionString }: PoolConfig): boolean => {
  if (!connectionString || connectionString.startsWith('/')) {
    return false
  }
  if (!URL.canParse(connectionString)) {
    return addressOf({ connectionString }) === undefined
  }
  const { pathname, search, hash } = new URL(connectionString)
  return `${pathname}${search}${hash}`.includes('@')
}

/**
 * Says which setting to check when an adapter can't connect, without the user and password in it
 */
const summarizeFailure = (adapterName: string, options: PoolConfig): string => {
  const failure = `${adapterName} can't connect to Postgres`
  if (isMisread(options)) {
    return `${failure}. Check that the connection string in its \`connection\` setting is a valid URL, with characters such as # and / in the password percent-encoded`
  }
  const address = addressOf(options)
  return `${failure}${address ? ` at ${address}` : ''}. Check its \`connection\` setting`
}

/**
 * Runs the first statement of an adapter, which connects. If that fails, the error says which adapter and setting it was.
 * @param adapterName the adapter's class
 * @param pool the pool the statement runs on
 * @param statement runs it
 * @throws the error of pg or Node.js if it can't connect, with what to check in its message and `help`. Other errors of
 * the statement are thrown as they are.
 */
export const connectWith = async <TResult>(
  adapterName: string,
  pool: Pool,
  statement: () => Promise<TResult>
): Promise<TResult> => {
  try {
    return await statement()
  } catch (error) {
    if (!isStatementError(error)) {
      explainError(error, () => ({
        summary: summarizeFailure(adapterName, pool.options),
        help: `Check that Postgres is running, and the host, port, user, password and database in the \`connection\` setting of ${adapterName}, or of the pool it's given`
      }))
    }
    throw error
  }
}

/**
 * Serializes an error of a connection to log it, without the `client` a pool puts on it, which would log the whole
 * client and its connection settings
 */
const serializeConnectionError = (error: Error) => {
  const serialized = serializeError(error) as Record<string, unknown>
  delete serialized.client
  return serialized
}

/**
 * Logs the errors of a pool's idle connections, such as those a database restart or failover drops. Without a
 * listener, one ends the process. Only for a pool the adapter made: the errors of a pool passed in are its owner's.
 * @param pool the pool the adapter made
 * @param logger returns the adapter's logger, which it doesn't have until it's prepared
 */
export const logIdleConnectionErrors = (
  pool: Pool,
  logger: () => Logger | undefined
): void => {
  pool.on('error', error =>
    logger()?.warn(
      'Lost an idle connection to Postgres. The pool connects again when one is needed.',
      { error: serializeConnectionError(error) }
    )
  )
}

/**
 * A client checked out for a transaction, which is listened to for errors until it's released
 */
export interface TransactionClient {
  client: PoolClient
  /**
   * Removes the error listener, to call just before the client is released
   */
  stopLoggingErrors: () => void
}

/**
 * Checks a client out of a pool, logging the first error of its connection while it's held. The pool stops listening
 * as it hands a client over, and without a listener an error ends the process. The listener is added in the pool's
 * callback, since the connection can fail before anything awaiting the pool runs again.
 * @param pool the pool, which may have been passed in
 * @param logger the adapter's logger
 * @returns the client, and how to stop listening to it
 */
export const checkOutTransactionClient = (
  pool: Pool,
  logger: Logger
): Promise<TransactionClient> =>
  new Promise((resolve, reject) => {
    pool.connect((connectError, client) => {
      if (!client) {
        reject(connectError)
        return
      }
      let isLogged = false
      // A lost connection can emit more than one error, and each needs a listener
      const listener = (error: Error) => {
        if (isLogged) {
          return
        }
        isLogged = true
        logger.warn(
          'Lost the connection of a transaction, which the database rolls back.',
          { error: serializeConnectionError(error) }
        )
      }
      client.on('error', listener)
      resolve({
        client,
        stopLoggingErrors: () => {
          client.removeListener('error', listener)
        }
      })
    })
  })
