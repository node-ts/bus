import {
  InsertWorkflowStateOptions,
  Logger,
  ResourcesNotProvisioned,
  WorkflowKeyConflict,
  WorkflowKeyHeld,
  WorkflowKeysDuplicated,
  WorkflowState
} from '@node-ts/bus-core'
import { DatabaseError, escapeLiteral } from 'pg'
import { WorkflowTableLocked } from './error'
import {
  addColumn,
  changeTable,
  columnExists,
  isTrue
} from './postgres-change-table'
import { hasErrorCode, Queryable, queryStoredData } from './postgres-sql'

/**
 * The column of a workflow's table that holds the key of an instance that was started by one. Only the tables of workflows
 * with keys have it, and it's null for instances that were saved without one.
 */
export const KEY_COLUMN_NAME = 'workflow_key'

/**
 * The rows that the unique index is on. An insert has to repeat it, or Postgres doesn't find the index.
 */
export const KEY_INDEX_PREDICATE = `${KEY_COLUMN_NAME} is not null`

/**
 * How long a start waits for a transaction that holds its key. Two that arrive together usually need less, and one that
 * waited for longer would keep a worker of the bus and a connection from other messages.
 */
const HELD_KEY_TIMEOUT = '1s'

const LOCK_NOT_AVAILABLE = '55P03'
const UNIQUE_VIOLATION = '23505'
const UNDEFINED_COLUMN = '42703'

/**
 * Raised when no unique index matches an `on conflict`
 */
const INVALID_COLUMN_REFERENCE = '42P10'

/**
 * The table of a workflow with keys, and the unique index on them
 */
export interface KeyedTable {
  /**
   * The quoted name of the table, with its schema
   */
  table: string
  /**
   * The quoted name of the index, without its schema
   */
  indexName: string
  /**
   * The quoted name of the index, with its schema
   */
  qualifiedIndexName: string
}

/**
 * Wraps a statement that writes a row, so that it waits for at most `HELD_KEY_TIMEOUT` at a time for a row or key that
 * another transaction holds. It returns the number of rows written as `written`.
 *
 * It's one statement, which sets the timeout and puts back what it was, since the handlers of a message share the client,
 * and a query of theirs can come between two of ours. Postgres resets it by itself when the transaction ends or fails, so
 * no connection goes back to the pool with it.
 * @param write creates the statement, given a condition to end its `where` with. The condition is true, and sets the
 * timeout when it's evaluated, so `previous` has to be in the statement's `from`.
 */
const withHeldKeyTimeout = (write: (setTimeout: string) => string): string => `
  with previous as (
    select current_setting('lock_timeout') as lock_timeout
  ), written as (
    ${write(`set_config('lock_timeout', '${HELD_KEY_TIMEOUT}', previous.lock_timeout is not null) is not null`)}
    returning 1
  ), counted as (
    select count(*)::int as rows from written
  )
  select counted.rows as written, set_config('lock_timeout', previous.lock_timeout, true)
  from counted, previous;`

/**
 * The SQL condition that the index exists, and keeps keys unique without refusing rows that have none
 */
const keyIndexExists = ({ table, qualifiedIndexName }: KeyedTable): string =>
  `exists (
  select 1 from pg_index
  where indexrelid = to_regclass(${escapeLiteral(qualifiedIndexName)})
    and indrelid = to_regclass(${escapeLiteral(table)})
    and indisunique
    and indisvalid
    and indnatts = 1
    and pg_get_indexdef(indexrelid, 1, false) = ${escapeLiteral(KEY_COLUMN_NAME)}
    and pg_get_expr(indpred, indrelid) = '(${KEY_COLUMN_NAME} IS NOT NULL)'
)`

const describeKeyColumn = (table: string): string =>
  `Postgres column "${KEY_COLUMN_NAME}" of ${table}`

const describeKeyIndex = (qualifiedIndexName: string): string =>
  `Postgres index ${qualifiedIndexName} (unique, on ${KEY_COLUMN_NAME} where ${KEY_INDEX_PREDICATE})`

/**
 * Says what to do about an index that has the name but isn't the one it should be, or isn't finished
 * @returns the end of the index's description, which is empty if there's no such index
 */
const adviseOnIndex = async (
  postgres: Queryable,
  qualifiedIndexName: string
): Promise<string> => {
  const { rows } = await postgres.query(
    `select indisvalid as valid from pg_index where indexrelid = to_regclass(${escapeLiteral(qualifiedIndexName)});`
  )
  const [index] = rows as { valid: boolean }[]
  if (!index) {
    return ''
  }
  return index.valid
    ? ', whose name another index has: drop that one before you provision'
    : ', which is there but not valid. If it is still being built, wait until that is done. If building it failed, drop it and provision again'
}

/**
 * Finds what keeps the keys of a workflow unique that its table lacks
 * @returns a description of each
 */
export const findMissingKeyResources = async (
  postgres: Queryable,
  keyedTable: KeyedTable
): Promise<string[]> => {
  const { table, qualifiedIndexName } = keyedTable
  const missing: string[] = []
  if (!(await isTrue(postgres, columnExists(table, KEY_COLUMN_NAME)))) {
    missing.push(describeKeyColumn(table))
  }
  if (!(await isTrue(postgres, keyIndexExists(keyedTable)))) {
    missing.push(
      `${describeKeyIndex(qualifiedIndexName)}${await adviseOnIndex(postgres, qualifiedIndexName)}`
    )
  }
  return missing
}

/**
 * Adds the column and its unique index to the table of a workflow with keys. Creating the index stops writes to the table
 * while Postgres reads it once.
 * @throws ResourcesNotProvisioned if an index has the name but isn't the one it should be, or isn't finished
 * @throws WorkflowKeysDuplicated if rows have the same key already
 * @throws WorkflowTableLocked if transactions hold the table each time it tries
 * @throws the error of pg, with what to do in its `help`, if the role doesn't own the table
 */
export const ensureKeyResourcesExist = async (
  postgres: Queryable,
  logger: Logger,
  keyedTable: KeyedTable
): Promise<void> => {
  const { table, indexName, qualifiedIndexName } = keyedTable
  const changes = [
    {
      adds: `column "${KEY_COLUMN_NAME}"`,
      isMade: columnExists(table, KEY_COLUMN_NAME),
      statement: addColumn(table, KEY_COLUMN_NAME, 'text')
    },
    {
      adds: `index ${indexName}`,
      isMade: `to_regclass(${escapeLiteral(qualifiedIndexName)}) is not null`,
      statement: `create unique index ${indexName} on ${table} (${KEY_COLUMN_NAME}) where ${KEY_INDEX_PREDICATE}`
    }
  ]
  try {
    for (const change of changes) {
      await changeTable(postgres, logger, {
        ...change,
        table,
        lockedMessage:
          "Other transactions kept a workflow's table locked, so what its keys need was not added to it yet",
        createLockedError: tries =>
          new WorkflowTableLocked(table, change.adds, tries)
      })
    }
  } catch (error) {
    // Its detail quotes a key
    throw hasErrorCode(error, UNIQUE_VIOLATION)
      ? new WorkflowKeysDuplicated(
          'PostgresPersistence',
          table,
          KEY_COLUMN_NAME
        )
      : error
  }
  // An index that was there may not be the right one, which would otherwise only be found once the service starts
  const missing = await findMissingKeyResources(postgres, keyedTable)
  if (missing.length) {
    throw new ResourcesNotProvisioned('PostgresPersistence', missing)
  }
}

/**
 * Whether a statement that ran out of a `lock_timeout` waited for its table, such as while a migration has it locked, rather
 * than for a row or a key. Postgres locks a table as it parses the statement, before it sets `HELD_KEY_TIMEOUT`, so the
 * timeout was one that the application or the database set. Only an error from parsing says where in the statement it is.
 */
const isWaitForTable = (error: unknown): boolean =>
  (error as DatabaseError).position !== undefined

/**
 * Inserts a new workflow state unless another has its key. While another transaction that hasn't ended has inserted the
 * key, it waits for that to end, but not for long.
 *
 * It inserts first, and only frees the key of a completed state if that conflicts, since most keys are new.
 * @param keyedTable the table, and what's in the error if it lacks the column or index
 * @param workflowState the state to store, with the `$version` it's stored with
 * @throws WorkflowKeyConflict if another state has the key
 * @throws WorkflowKeyHeld if a transaction still holds the key after the wait. The transaction this is in has failed then.
 * @throws ResourcesNotProvisioned if the table lacks the column or index
 */
export const insertWithKey = async (
  postgres: Queryable,
  { table, qualifiedIndexName }: KeyedTable,
  workflowState: WorkflowState,
  { key, replaceCompleted }: InsertWorkflowStateOptions
): Promise<void> => {
  const { $name, $workflowId, $version } = workflowState
  const write = async (sql: string, values: unknown[]): Promise<boolean> => {
    const { rows } = await queryStoredData(postgres, sql, values)
    return (rows as { written: number }[])[0].written === 1
  }
  const insert = async (): Promise<boolean> =>
    write(
      withHeldKeyTimeout(
        // on conflict do nothing, since a unique violation would fail the statement, and its error would quote the key
        setTimeout => `
        insert into ${table} (id, version, data, ${KEY_COLUMN_NAME})
        select $1::uuid, $2::int, $3::jsonb, $4::text from previous
        where ${setTimeout}
        on conflict (${KEY_COLUMN_NAME}) where ${KEY_INDEX_PREDICATE} do nothing`
      ),
      [$workflowId, $version, JSON.stringify(workflowState), key]
    )
  const freeCompleted = async (): Promise<boolean> =>
    write(
      withHeldKeyTimeout(
        setTimeout => `
        update ${table} set ${KEY_COLUMN_NAME} = null from previous
        where ${KEY_COLUMN_NAME} = $1 and data->>'$status' = 'complete'
          and ${setTimeout}`
      ),
      [key]
    )

  let isInserted: boolean
  try {
    isInserted =
      (await insert()) ||
      (replaceCompleted && (await freeCompleted()) && (await insert()))
  } catch (error) {
    if (hasErrorCode(error, LOCK_NOT_AVAILABLE) && !isWaitForTable(error)) {
      throw new WorkflowKeyHeld($name, $workflowId, error)
    }
    if (
      hasErrorCode(error, UNDEFINED_COLUMN) ||
      hasErrorCode(error, INVALID_COLUMN_REFERENCE)
    ) {
      // Only when initialize() didn't check, or an index is there under the name that isn't the one it needs
      throw new ResourcesNotProvisioned('PostgresPersistence', [
        describeKeyColumn(table),
        describeKeyIndex(qualifiedIndexName)
      ])
    }
    throw error
  }
  if (!isInserted) {
    throw new WorkflowKeyConflict($name, $workflowId)
  }
}
