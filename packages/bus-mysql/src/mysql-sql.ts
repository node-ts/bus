import { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createHash } from 'node:crypto'

/**
 * The persistence, as errors name it
 */
export const MYSQL_PERSISTENCE_NAME = 'MysqlPersistence'

/**
 * Runs statements: a connection of the pool, or a fake one in a unit test
 */
export type Queryable = Pick<Connection, 'query' | 'execute'>

/**
 * The errors of the server that are handled, by number. Their names in `code` can't be used: `mysql2` has those of MySQL,
 * and MariaDB uses some of the numbers for something else.
 */
export enum ErrorNumber {
  UnknownDatabase = 1049,
  UnknownColumn = 1054,
  DuplicateColumn = 1060,
  DuplicateIndex = 1061,
  DuplicateEntry = 1062,
  NoSuchTable = 1146,
  LockWaitTimeout = 1205,
  Deadlock = 1213,
  OptionPreventsStatement = 1290,
  UnknownSavepoint = 1305,
  TransactionInProgress = 1568,
  ReadOnlyTransaction = 1792,
  ReadOnlyMode = 1836,
  ImpossibleConversion = 3988
}

/**
 * Whether an error is the server reporting one of some errors
 */
export const hasErrorNumber = (
  error: unknown,
  ...errorNumbers: ErrorNumber[]
): boolean =>
  errorNumbers.includes((error as { errno?: number } | undefined)?.errno ?? 0)

/**
 * Whether an error says that the server is read-only, such as after a failover. Its connections stay open, so they have to
 * be closed for the pool to connect to the new primary.
 */
export const isReadOnlyError = (error: unknown): boolean =>
  hasErrorNumber(
    error,
    ErrorNumber.OptionPreventsStatement,
    ErrorNumber.ReadOnlyTransaction,
    ErrorNumber.ReadOnlyMode
  )

/**
 * Quotes a name for use in SQL
 */
export const quoteName = (name: string): string =>
  `\`${name.replaceAll('`', '``')}\``

/**
 * Quotes a database and the name of a table in it for use in SQL
 */
export const qualifyName = (databaseName: string, name: string): string =>
  `${quoteName(databaseName)}.${quoteName(name)}`

/**
 * Hashes what identifies something, to compare it by. MySQL compares text by its collation, most of which ignore case or
 * spaces at the end, and can't index more than 3072 bytes. JSON keeps the parts and their types apart.
 * @returns the SHA-256 in hexadecimal, so it's safe to put in SQL
 */
export const hashOf = (...parts: (string | number | boolean)[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/**
 * Writes hashes as a list of SQL literals, in an order that's always the same, so that statements lock their rows in it
 */
export const hashList = (hashes: string[]): string =>
  `(${[...hashes]
    .sort()
    .map(hash => `x'${hash}'`)
    .join(', ')})`

/**
 * The time by the database's clock, whatever the time zone of the session is
 */
export const NOW = 'utc_timestamp(6)'

/**
 * Writes a time as a `datetime` in UTC, since the driver would write it in the time zone it's configured with
 */
export const toDateTime = (date: Date): string =>
  date.toISOString().replace('T', ' ').replace('Z', '')

/**
 * The SQL expression that reads a `datetime` as text, whatever the driver does with dates. `fromDateTime` parses it.
 */
export const selectDateTime = (column: string): string =>
  `date_format(${column}, '%Y-%m-%dT%H:%i:%s.%f') as ${column}`

/**
 * Parses what `selectDateTime` reads. A `Date` has no microseconds.
 */
export const fromDateTime = (text: string): Date =>
  new Date(`${text.slice(0, 23)}Z`)

/**
 * Runs a statement, whatever the driver is configured to return. With values, the server prepares it. The driver would
 * otherwise put them in the SQL, which is only safe if it knows the session's `sql_mode`, and leave them on errors.
 * @returns the rows, or for a statement that returns none, what it did
 */
export const run = async <
  TResult extends ResultSetHeader | RowDataPacket[] = ResultSetHeader
>(
  connection: Queryable,
  sql: string,
  values?: (string | number | null)[]
): Promise<TResult> => {
  const options = {
    sql,
    // The driver uses a function of the pool's, unless there's one here
    typeCast: (_field: unknown, next: () => unknown) => next(),
    rowsAsArray: false,
    nestTables: false,
    namedPlaceholders: false
  }
  const [result] = values
    ? await connection.execute<TResult>({ ...options, values })
    : await connection.query<TResult>(options)
  return result
}

/**
 * Ends a transaction, whatever the session's `completion_type` is, which could begin another or disconnect
 */
export const COMMIT = 'commit and no chain no release'
export const ROLLBACK = 'rollback and no chain no release'

/**
 * Begins a transaction at read committed, whatever the defaults of the session are. Under repeatable read, statements lock
 * the gaps between rows too, which blocks inserts of other messages and deadlocks more.
 */
export const begin = async (connection: Queryable): Promise<void> => {
  const characteristics =
    'set transaction isolation level read committed, read write'
  try {
    await run(connection, characteristics)
  } catch (error) {
    if (!hasErrorNumber(error, ErrorNumber.TransactionInProgress)) {
      throw error
    }
    // Something else that uses the pool left it open
    await run(connection, ROLLBACK)
    await run(connection, characteristics)
  }
  await run(connection, 'start transaction')
}

/**
 * Begins an insert. With `unique_checks` and `foreign_key_checks` both off, as an application can set on its pool, MariaDB
 * locks the whole table for the first insert into one that's empty, until the transaction ends, and undoes that insert too
 * if a later one fails. So it's told to check for this statement. MySQL doesn't do that, and reads it as a comment.
 */
export const INSERT = '/*M! set statement unique_checks = 1 for */ insert'

const SERVER_STATUS_IN_TRANSACTION = 1

/**
 * Whether the server said, as it answered a statement that returns no rows, that a transaction is open
 */
export const isInTransaction = ({ serverStatus }: ResultSetHeader): boolean =>
  (serverStatus & SERVER_STATUS_IN_TRANSACTION) !== 0

/**
 * The size up to which statements are sent without looking at the server's `max_allowed_packet`, which nobody sets lower
 */
export const ALWAYS_ALLOWED_BYTES = 512 * 1024

/**
 * More than a statement takes besides its values
 */
const STATEMENT_OVERHEAD_BYTES = 4 * 1024

/**
 * Checks that the server accepts a statement with values of some size. It would close the connection if it doesn't.
 * @param size the size of the values in bytes
 * @param createError creates what's thrown if they're too large, given the server's limit
 */
export const assertAllowedSize = async (
  connection: Queryable,
  size: number,
  createError: (maxAllowedPacket: number) => Error
): Promise<void> => {
  if (size <= ALWAYS_ALLOWED_BYTES) {
    return
  }
  const [{ maxAllowedPacket }] = await run<
    ({ maxAllowedPacket: number } & RowDataPacket)[]
  >(connection, 'select @@max_allowed_packet as maxAllowedPacket')
  if (size + STATEMENT_OVERHEAD_BYTES > maxAllowedPacket) {
    throw createError(maxAllowedPacket)
  }
}
