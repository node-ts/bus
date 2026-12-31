import { Logger, ResourcesNotProvisioned } from '@node-ts/bus-core'
import { OutgoingMessagesTableLocked } from './error'
import {
  addColumn,
  changeTable,
  columnExists,
  isTrue
} from './postgres-change-table'
import { hasErrorCode, isUndefinedTableError, Queryable } from './postgres-sql'

/**
 * The column of the outgoing messages table that holds how often the transport refused a message, and why. It was added
 * after 2.0, so a table that was provisioned before may not have it.
 */
export const FAILURE_COLUMN_NAME = 'failure'

const UNDEFINED_COLUMN = '42703'

/**
 * Whether the outgoing messages table has the column
 */
export const hasFailureColumn = async (
  postgres: Queryable,
  table: string
): Promise<boolean> =>
  isTrue(postgres, columnExists(table, FAILURE_COLUMN_NAME))

/**
 * Describes the column for `ResourcesNotProvisioned`
 */
export const describeFailureColumn = (table: string): string =>
  `Postgres column "${FAILURE_COLUMN_NAME}" of ${table}, which \`bus provision\` adds for a bus configured with withDelayedDelivery({ parkAfterRefusals })`

/**
 * Adds the column to a table that was provisioned without it
 * @throws OutgoingMessagesTableLocked if transactions hold the table each time it tries
 * @throws the error of pg, with what to do in its `help`, if the role doesn't own the table
 */
export const ensureFailureColumnExists = async (
  postgres: Queryable,
  logger: Logger,
  table: string
): Promise<void> =>
  changeTable(postgres, logger, {
    table,
    adds: `column "${FAILURE_COLUMN_NAME}"`,
    isMade: columnExists(table, FAILURE_COLUMN_NAME),
    statement: addColumn(table, FAILURE_COLUMN_NAME, 'jsonb'),
    lockedMessage:
      'Other transactions kept the outgoing messages table locked, so a column was not added to it yet',
    createLockedError: tries =>
      new OutgoingMessagesTableLocked(table, FAILURE_COLUMN_NAME, tries)
  })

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
