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
  hashOf,
  MYSQL_PERSISTENCE_NAME,
  qualifyName,
  run
} from './mysql-sql'
import { resolveTableName, saveWorkflowState } from './mysql-workflow-state'

/**
 * The table that says which instance has each key, of every workflow that's started by one. No workflow's own table can
 * have this name, as those start with `bus_workflow_`.
 */
export const INSTANCE_KEYS_TABLE_NAME = 'bus_instance_keys'

/**
 * How long a start waits for a transaction that holds its key, which is the least that InnoDB can be set to. Two that
 * arrive together usually need less, and one that waited for longer would keep a worker of the bus and a connection from
 * other messages.
 */
const HELD_KEY_TIMEOUT_S = 1

/**
 * Sets what an insert with a key needs of the session, and keeps what it was in variables of the session. With
 * `unique_checks` and `foreign_key_checks` both off, MariaDB locks the whole table for the first insert into one that's
 * empty, and undoes that insert too if a later one fails. No hint does this for one statement on MySQL.
 */
const SET_SESSION = `set
  @bus_lock_wait_timeout = @@session.innodb_lock_wait_timeout,
  @bus_unique_checks = @@session.unique_checks,
  session innodb_lock_wait_timeout = ${HELD_KEY_TIMEOUT_S},
  session unique_checks = 1`

const RESTORE_SESSION = `set
  session innodb_lock_wait_timeout = @bus_lock_wait_timeout,
  session unique_checks = @bus_unique_checks`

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
 * Inserts a key for an instance. While another transaction that hasn't ended has inserted or replaced it, it waits for
 * that to end, but not for long.
 * @returns whether the key was free
 * @throws ResourcesNotProvisioned if the table doesn't exist
 */
const insertKey = async (
  connection: PoolConnection,
  keysTable: string,
  keyHash: string,
  workflowId: string
): Promise<boolean> => {
  try {
    await run(
      connection,
      `insert into ${keysTable} (key_hash, id) values (unhex(?), ?)`,
      [keyHash, workflowId]
    )
    return true
  } catch (error) {
    // Only the statement failed. The error isn't kept, as its message quotes the key.
    if (hasErrorNumber(error, ErrorNumber.DuplicateEntry)) {
      return false
    }
    if (hasErrorNumber(error, ErrorNumber.NoSuchTable)) {
      // Only when initialize() didn't check
      throw new ResourcesNotProvisioned(MYSQL_PERSISTENCE_NAME, [
        `MySQL table ${keysTable}`
      ])
    }
    throw error
  }
}

/**
 * Takes a key over from an instance whose row was deleted, or one that has completed if that's asked for.
 *
 * It looks before it updates. An update that checks the instance itself locks the key even if it can't have it, so all but
 * one of those that lost a race for a new key would deadlock. One that joins the instance also keeps a running one locked
 * until the transaction ends. Nothing can come in between: a completed instance never runs again, and the update only
 * takes the key from the instance that was looked at. One that's being completed still counts as running, and the retry finds
 * out.
 * @returns whether it has the key now
 */
const takeKeyOver = async (
  connection: PoolConnection,
  keysTable: string,
  workflowTable: string,
  keyHash: string,
  workflowId: string,
  replaceCompleted: boolean
): Promise<boolean> => {
  const [holder] = await run<({ id: string } & RowDataPacket)[]>(
    connection,
    `select held.id as id from ${keysTable} held
      left join ${workflowTable} instance on instance.id = held.id
      where held.key_hash = unhex(?) and (instance.id is null
        ${replaceCompleted ? `or instance.status = '${WorkflowStatus.Complete}'` : ''})`,
    [keyHash]
  )
  if (!holder) {
    return false
  }
  const { affectedRows } = await run(
    connection,
    `update ${keysTable} set id = ? where key_hash = unhex(?) and id = ?`,
    [workflowId, keyHash, holder.id]
  )
  return affectedRows === 1
}

/**
 * Inserts a new workflow state and its key, unless another instance has the key. Call it in a transaction, which keeps
 * the two together.
 *
 * The key comes first, and who has it is only looked at if that conflicts, since most keys are new. When several replace
 * the same completed instance at once, each has a shared lock on the key by then, so most of them deadlock.
 * @throws WorkflowKeyConflict if another instance has the key
 * @throws ResourcesNotProvisioned if there's no table for keys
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
  const keysTable = qualifyName(databaseName, INSTANCE_KEYS_TABLE_NAME)
  const workflowTable = qualifyName(databaseName, resolveTableName($name))
  // The keys of every workflow are in one table
  const keyHash = hashOf($name, key)
  await withKeySession(connection, async () => {
    const hasKey =
      (await insertKey(connection, keysTable, keyHash, $workflowId)) ||
      (await takeKeyOver(
        connection,
        keysTable,
        workflowTable,
        keyHash,
        $workflowId,
        replaceCompleted
      ))
    if (!hasKey) {
      throw new WorkflowKeyConflict($name, $workflowId)
    }
    await saveWorkflowState(connection, databaseName, workflowState)
  })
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
