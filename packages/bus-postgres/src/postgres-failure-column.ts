import { Logger, ResourcesNotProvisioned, sleep } from '@node-ts/bus-core'
import { escapeLiteral } from 'pg'
import { OutgoingMessagesTableLocked } from './error'
import { explainError } from './explain-error'
import { hasErrorCode, isUndefinedTableError, Queryable } from './postgres-sql'

/**
 * The column of the outgoing messages table that holds how often the transport refused a message, and why. It was added
 * after 2.0, so a table that was provisioned before may not have it.
 */
export const FAILURE_COLUMN_NAME = 'failure'

/**
 * How long adding the column waits for the transactions that use the table. Everything else that uses the table waits
 * behind it.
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
const UNDEFINED_COLUMN = '42703'

/**
 * The SQL condition that the outgoing messages table has the column
 */
const columnExists = (table: string): string => `exists (
  select 1 from pg_attribute
  where attrelid = to_regclass(${escapeLiteral(table)})
    and attname = ${escapeLiteral(FAILURE_COLUMN_NAME)}
    and not attisdropped
)`

/**
 * Whether the outgoing messages table has the column
 */
export const hasFailureColumn = async (
  postgres: Queryable,
  table: string
): Promise<boolean> => {
  const result = await postgres.query(
    `select ${columnExists(table)} as exists;`
  )
  return (result.rows as { exists: boolean }[])[0].exists
}

/**
 * Describes the column for `ResourcesNotProvisioned`
 */
export const describeFailureColumn = (table: string): string =>
  `Postgres column "${FAILURE_COLUMN_NAME}" of ${table}, which \`bus provision\` adds for a bus configured with withDelayedDelivery({ parkAfterRefusals })`

/**
 * Adds the column to a table that was provisioned without it. It only locks the table if the column is missing, since
 * even `add column if not exists` waits for every transaction that uses the table, and gives up soon if there are any.
 * @throws OutgoingMessagesTableLocked if they hold the table each time it tries
 * @throws the error of pg, with what to do in its `help`, if the role doesn't own the table
 */
export const ensureFailureColumnExists = async (
  postgres: Queryable,
  logger: Logger,
  table: string
): Promise<void> => {
  // The timeout is only set for this statement's own transaction
  const sql = `
    do $$
    begin
      if not ${columnExists(table)} then
        perform set_config('lock_timeout', '${LOCK_TIMEOUT}', true);
        alter table ${table} add column ${FAILURE_COLUMN_NAME} jsonb;
      end if;
    end
    $$;
  `
  logger.debug('Ensuring failure column exists', { sql })
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    if (attempt > 1) {
      await sleep(RETRY_AFTER_MS)
    }
    try {
      await postgres.query(sql)
      return
    } catch (error) {
      if (hasErrorCode(error, DUPLICATE_COLUMN)) {
        // Another process added it meanwhile
        return
      }
      if (hasErrorCode(error, INSUFFICIENT_PRIVILEGE)) {
        explainError(error, () => ({
          summary: `PostgresPersistence can't add the column "${FAILURE_COLUMN_NAME}" to ${table}`,
          help: "Only the owner of a table can add a column to it. Provision with the role that created the table, or one that's a member of it."
        }))
      }
      if (!hasErrorCode(error, LOCK_NOT_AVAILABLE)) {
        throw error
      }
      logger.warn(
        'Other transactions kept the outgoing messages table locked, so a column was not added to it yet',
        { table, column: FAILURE_COLUMN_NAME, attempt, tries: TRIES }
      )
    }
  }
  throw new OutgoingMessagesTableLocked(table, FAILURE_COLUMN_NAME, TRIES)
}

/**
 * Runs a statement that uses the column, for a bus that may never have checked that it's there
 * @throws ResourcesNotProvisioned if the column or its table doesn't exist
 */
export const withFailureColumn = async <TResult>(
  table: string,
  statement: () => Promise<TResult>
): Promise<TResult> => {
  try {
    return await statement()
  } catch (error) {
    if (hasErrorCode(error, UNDEFINED_COLUMN)) {
      throw new ResourcesNotProvisioned('PostgresPersistence', [
        describeFailureColumn(table)
      ])
    }
    if (isUndefinedTableError(error)) {
      throw new ResourcesNotProvisioned('PostgresPersistence', [
        `Postgres table ${table}`
      ])
    }
    throw error
  }
}
