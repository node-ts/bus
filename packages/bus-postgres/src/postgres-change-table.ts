import { Logger, sleep } from '@node-ts/bus-core'
import { escapeIdentifier, escapeLiteral } from 'pg'
import { explainError } from './explain-error'
import { hasErrorCode, isDuplicateObjectError, Queryable } from './postgres-sql'

/**
 * How long changing a table waits for the transactions that use it. Everything else that uses the table waits behind it.
 */
const LOCK_TIMEOUT = '2s'

const TRIES = 5

/**
 * How long everything that waited behind one try has before the next
 */
const RETRY_AFTER_MS = 500

const LOCK_NOT_AVAILABLE = '55P03'
const DUPLICATE_COLUMN = '42701'
const INSUFFICIENT_PRIVILEGE = '42501'

/**
 * A change to a table that may be in use
 */
export interface TableChange {
  /**
   * The quoted name of the table, with its schema
   */
  table: string
  /**
   * What the change adds, for logs and errors, such as `column "failure"`
   */
  adds: string
  /**
   * A SQL condition that's true when it's been made. It's checked without locking the table.
   */
  isMade: string
  /**
   * The statement that makes it
   */
  statement: string
  /**
   * Logged each time other transactions keep the table locked
   */
  lockedMessage: string
  /**
   * Creates the error for when they still do after the last try, given how many there were
   */
  createLockedError: (tries: number) => Error
}

/**
 * The SQL condition that a table has a column
 */
export const columnExists = (table: string, column: string): string => `exists (
  select 1 from pg_attribute
  where attrelid = to_regclass(${escapeLiteral(table)})
    and attname = ${escapeLiteral(column)}
    and not attisdropped
)`

/**
 * Whether a SQL condition is true
 */
export const isTrue = async (
  postgres: Queryable,
  condition: string
): Promise<boolean> => {
  const result = await postgres.query(`select ${condition} as is_true;`)
  return (result.rows as { is_true: boolean }[])[0].is_true
}

/**
 * Changes a table that was provisioned before. It only locks the table if the change isn't made yet, since even
 * `add column if not exists` waits for every transaction that uses the table, and gives up soon if there are any.
 * @throws the change's own error if they hold the table each time it tries
 * @throws the error of pg, with what to do in its `help`, if the role doesn't own the table
 */
export const changeTable = async (
  postgres: Queryable,
  logger: Logger,
  {
    table,
    adds,
    isMade,
    statement,
    lockedMessage,
    createLockedError
  }: TableChange
): Promise<void> => {
  // The timeout is only set for this statement's own transaction
  const sql = `
    do $$
    begin
      if not ${isMade} then
        perform set_config('lock_timeout', '${LOCK_TIMEOUT}', true);
        ${statement};
      end if;
    end
    $$;
  `
  logger.debug('Ensuring table was changed', { table, adds, sql })
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    if (attempt > 1) {
      await sleep(RETRY_AFTER_MS)
    }
    try {
      await postgres.query(sql)
      return
    } catch (error) {
      if (
        (hasErrorCode(error, DUPLICATE_COLUMN) ||
          isDuplicateObjectError(error)) &&
        // A unique index also fails like this when rows that are there already aren't unique
        (await isTrue(postgres, isMade))
      ) {
        // Another process made it meanwhile
        return
      }
      if (hasErrorCode(error, INSUFFICIENT_PRIVILEGE)) {
        explainError(error, () => ({
          summary: `PostgresPersistence can't add the ${adds} to ${table}`,
          help: "Only the owner of a table can change it. Provision with the role that created the table, or one that's a member of it."
        }))
      }
      if (!hasErrorCode(error, LOCK_NOT_AVAILABLE)) {
        throw error
      }
      logger.warn(lockedMessage, { table, adds, attempt, tries: TRIES })
    }
  }
  throw createLockedError(TRIES)
}

/**
 * The statement that adds a column to a table
 */
export const addColumn = (
  table: string,
  column: string,
  type: string
): string =>
  `alter table ${table} add column ${escapeIdentifier(column)} ${type}`
