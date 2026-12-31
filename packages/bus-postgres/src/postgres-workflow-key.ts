import {
  InsertWorkflowStateOptions,
  Logger,
  ResourcesNotProvisioned,
  WorkflowKeyConflict,
  WorkflowState
} from '@node-ts/bus-core'
import { escapeLiteral } from 'pg'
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
    const isOther = await isTrue(
      postgres,
      `to_regclass(${escapeLiteral(qualifiedIndexName)}) is not null`
    )
    missing.push(
      `${describeKeyIndex(qualifiedIndexName)}${isOther ? ', whose name another index has: drop that one before you provision' : ''}`
    )
  }
  return missing
}

/**
 * Adds the column and its unique index to the table of a workflow with keys. Creating the index stops writes to the table
 * while Postgres reads it once.
 * @throws WorkflowTableLocked if transactions hold the table each time it tries
 * @throws the error of pg, with what to do in its `help`, if the role doesn't own the table
 */
export const ensureKeyResourcesExist = async (
  postgres: Queryable,
  logger: Logger,
  { table, indexName, qualifiedIndexName }: KeyedTable
): Promise<void> => {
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
}

/**
 * Inserts a new workflow state unless another has its key. While another transaction that hasn't ended has inserted the
 * key, it waits for that to end.
 *
 * It inserts first, and only frees the key of a completed state if that conflicts, since most keys are new.
 * @param keyedTable the table, and what's in the error if it lacks the column or index
 * @param workflowState the state to store, with the `$version` it's stored with
 * @throws WorkflowKeyConflict if another state has the key
 * @throws ResourcesNotProvisioned if the table lacks the column or index
 */
export const insertWithKey = async (
  postgres: Queryable,
  { table, qualifiedIndexName }: KeyedTable,
  workflowState: WorkflowState,
  { key, replaceCompleted }: InsertWorkflowStateOptions
): Promise<void> => {
  const { $name, $workflowId, $version } = workflowState
  const insert = async (): Promise<boolean> => {
    // on conflict do nothing, since a unique violation would fail the statement, and its error would quote the key
    const { rowCount } = await queryStoredData(
      postgres,
      `
      insert into ${table} (id, version, data, ${KEY_COLUMN_NAME})
      values ($1, $2, $3, $4)
      on conflict (${KEY_COLUMN_NAME}) where ${KEY_INDEX_PREDICATE} do nothing;`,
      [$workflowId, $version, JSON.stringify(workflowState), key]
    )
    return rowCount === 1
  }
  const freeCompleted = async (): Promise<boolean> => {
    const { rowCount } = await queryStoredData(
      postgres,
      `
      update ${table}
      set ${KEY_COLUMN_NAME} = null
      where ${KEY_COLUMN_NAME} = $1 and data->>'$status' = 'complete';`,
      [key]
    )
    return rowCount === 1
  }

  let isInserted: boolean
  try {
    isInserted =
      (await insert()) ||
      (replaceCompleted && (await freeCompleted()) && (await insert()))
  } catch (error) {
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
