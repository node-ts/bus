import {
  InsertWorkflowStateOptions,
  ResourcesNotProvisioned,
  WorkflowKeyConflict,
  WorkflowKeyHeld,
  WorkflowState,
  WorkflowStatus
} from '@node-ts/bus-core'
import { PoolConnection, RowDataPacket } from 'mysql2/promise'
import {
  ErrorNumber,
  hasErrorNumber,
  MYSQL_PERSISTENCE_NAME,
  qualifyName,
  Queryable,
  quoteName,
  run
} from './mysql-sql'
import { createRow, resolveTableName } from './mysql-workflow-state'

/**
 * The column of a workflow's table that holds the key of an instance that was started by one, and the name of the unique
 * index on it. Only the tables of workflows with keys have them. It's null for instances that were saved without a key, and
 * a unique index allows any number of those.
 */
export const KEY_COLUMN_NAME = 'workflow_key'

export const KEY_COLUMN_DEFINITION = `${KEY_COLUMN_NAME} char(64) character set ascii collate ascii_bin null`
export const KEY_INDEX_DEFINITION = `unique index ${KEY_COLUMN_NAME} (${KEY_COLUMN_NAME})`

/**
 * How long a start waits for a transaction that holds its key, which is the least that InnoDB can be set to. Two that
 * arrive together usually need less, and one that waited for longer would keep a worker of the bus and a connection from
 * other messages.
 */
const HELD_KEY_TIMEOUT_S = 1

/**
 * Sets what an insert with a key needs of the session, and keeps what it was in variables of the session. InnoDB may not
 * check a unique index without `unique_checks`. No hint does this for one statement on MySQL.
 */
const SET_SESSION = `set
  @bus_lock_wait_timeout = @@session.innodb_lock_wait_timeout,
  @bus_unique_checks = @@session.unique_checks,
  session innodb_lock_wait_timeout = ${HELD_KEY_TIMEOUT_S},
  session unique_checks = 1`

const RESTORE_SESSION = `set
  session innodb_lock_wait_timeout = @bus_lock_wait_timeout,
  session unique_checks = @bus_unique_checks`

export const describeKeyColumn = (table: string): string =>
  `MySQL column ${quoteName(KEY_COLUMN_NAME)} of ${table}`

export const describeKeyIndex = (table: string): string =>
  `MySQL index ${quoteName(KEY_COLUMN_NAME)} (unique, on ${KEY_COLUMN_NAME}) of ${table}`

/**
 * Finds the tables whose index on the key keeps it unique, rather than being another index with its name
 */
export const findTablesWithKeyIndex = async (
  connection: Queryable,
  databaseName: string,
  tableNames: string[]
): Promise<Set<string>> => {
  const rows = await run<({ name: string } & RowDataPacket)[]>(
    connection,
    `select table_name as name from information_schema.statistics
      where table_schema = ? and index_name = '${KEY_COLUMN_NAME}'
        and table_name in (${tableNames.map(() => '?').join(', ')})
      group by table_name
      having count(*) = 1 and max(non_unique) = 0 and max(sub_part) is null
        and max(column_name) = '${KEY_COLUMN_NAME}'`,
    [databaseName, ...tableNames]
  )
  return new Set(rows.map(({ name }) => name))
}

/**
 * Does something with the session set for an insert with a key, and puts it back. The caller must be the only one who uses
 * the connection meanwhile. If the session can't be put back, the connection is closed, so nothing else gets it as it is.
 */
const withKeySession = async <TResult>(
  connection: PoolConnection,
  work: () => Promise<TResult>
): Promise<TResult> => {
  await run(connection, SET_SESSION)
  try {
    return await work()
  } finally {
    // The transaction can't go on without its connection, so what uses it next finds out
    await run(connection, RESTORE_SESSION).catch(() => connection.destroy())
  }
}

/**
 * Inserts a new workflow state unless another has its key. While another transaction that hasn't ended has inserted the
 * key, it waits for that to end, but not for long.
 *
 * It inserts first, and only frees the key of a completed state if that conflicts, since most keys are new. When several
 * replace the same completed state at once, each has a shared lock on it by then, so all but one deadlock.
 * @throws WorkflowKeyConflict if another state has the key
 * @throws ResourcesNotProvisioned if the table lacks the column
 * @throws WorkflowStateTooLarge if the server wouldn't accept the state
 * @throws the driver's error for a deadlock, or if a transaction still holds the key after the wait. `reportHeldKey` turns
 * those into `WorkflowKeyHeld`.
 */
export const insertWithKey = async (
  connection: PoolConnection,
  databaseName: string,
  workflowState: WorkflowState,
  { key, replaceCompleted }: InsertWorkflowStateOptions
): Promise<void> => {
  const { $name, $workflowId } = workflowState
  const table = qualifyName(databaseName, resolveTableName($name))
  const { version, status, lookups, data } = await createRow(
    connection,
    workflowState
  )
  const insert = async (): Promise<boolean> => {
    try {
      await run(
        connection,
        `insert into ${table} (id, version, status, lookups, data, ${KEY_COLUMN_NAME}) values (?, ?, ?, ?, ?, ?)`,
        [$workflowId, version, status, lookups, data, key]
      )
      return true
    } catch (error) {
      // Only the statement failed. The error isn't kept, as its message quotes the key.
      if (hasErrorNumber(error, ErrorNumber.DuplicateEntry)) {
        return false
      }
      throw error
    }
  }
  const freeCompleted = async (): Promise<boolean> => {
    const { affectedRows } = await run(
      connection,
      `update ${table} set ${KEY_COLUMN_NAME} = null
        where ${KEY_COLUMN_NAME} = ? and status = '${WorkflowStatus.Complete}'`,
      [key]
    )
    return affectedRows === 1
  }

  let isInserted: boolean
  try {
    isInserted = await withKeySession(
      connection,
      async () =>
        (await insert()) ||
        (replaceCompleted && (await freeCompleted()) && (await insert()))
    )
  } catch (error) {
    if (hasErrorNumber(error, ErrorNumber.UnknownColumn)) {
      // Only when initialize() didn't check
      throw new ResourcesNotProvisioned(MYSQL_PERSISTENCE_NAME, [
        describeKeyColumn(table),
        describeKeyIndex(table)
      ])
    }
    throw error
  }
  if (!isInserted) {
    throw new WorkflowKeyConflict($name, $workflowId)
  }
}

/**
 * Reports what an insert with a key fails with while another transaction holds the key. That's a wait that took too long,
 * after which this transaction goes on, unless the server has `innodb_rollback_on_timeout`. Or it's a deadlock, which rolls
 * this transaction back: when one that inserted the key is rolled back, all but one of those that wait for it deadlock.
 * @param workflowState the state that's inserted
 * @param insert inserts it with `insertWithKey`
 * @throws WorkflowKeyHeld for either
 */
export const reportHeldKey = async (
  { $name, $workflowId }: WorkflowState,
  insert: () => Promise<void>
): Promise<void> => {
  try {
    await insert()
  } catch (error) {
    throw hasErrorNumber(
      error,
      ErrorNumber.LockWaitTimeout,
      ErrorNumber.Deadlock
    )
      ? new WorkflowKeyHeld($name, $workflowId, error)
      : error
  }
}
