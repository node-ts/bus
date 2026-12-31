import {
  WorkflowState,
  WorkflowStateQuery,
  WorkflowStateVersionConflict,
  WorkflowStatus
} from '@node-ts/bus-core'
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { WorkflowStateTooLarge } from './error'
import {
  assertAllowedSize,
  ErrorNumber,
  hasErrorNumber,
  hashOf,
  qualifyName,
  Queryable,
  quoteName,
  run
} from './mysql-sql'

/**
 * The longest name of a table or column that MySQL has
 */
const MAX_NAME_LENGTH = 64

/**
 * How many hex characters of a hash tell names apart that would be the same
 */
const NAME_HASH_LENGTH = 12

const TABLE_PREFIX = 'bus_workflow_'

const LOOKUP_PREFIX = 'lookup_'

/**
 * Turns text into a part of a name that never has to be quoted
 */
const toNamePart = (text: string): string =>
  text.replace(/[^0-9a-zA-Z]+/g, '_').replace(/^_|_$/g, '')

const shortHashOf = (text: string): string =>
  hashOf(text).slice(0, NAME_HASH_LENGTH)

/**
 * Resolves the name of the table of a workflow state, which is lowercase, since some servers ignore the case of names.
 * States with similar names can share a table, as lookups are by the exact name too.
 * @example resolveTableName('@my-app/order-state') => 'bus_workflow_my_app_order_state'
 */
export const resolveTableName = (workflowStateName: string): string => {
  const name = `${TABLE_PREFIX}${toNamePart(workflowStateName).toLowerCase()}`
  if (name !== TABLE_PREFIX && name.length <= MAX_NAME_LENGTH) {
    return name
  }
  const suffix = `_${shortHashOf(workflowStateName)}`
  return `${name.slice(0, MAX_NAME_LENGTH - suffix.length)}${suffix}`
}

/**
 * The column, with an index of the same name, that instances are looked up in by a field
 */
export interface LookupColumn {
  /**
   * The field of the workflow state
   */
  field: string
  /**
   * The name of the column and of its index
   */
  name: string
  /**
   * The SQL expression of its value
   */
  expression: string
}

/**
 * The key of a field in the `lookups` of a row, which is safe in a JSON path whatever the field is called
 */
const lookupKeyOf = (field: string): string => `f${shortHashOf(field)}`

/**
 * Resolves the column for looking up a field. Its name ends in a hash of the field, since MySQL ignores the case of
 * column names. It's virtual, so adding one doesn't rebuild the table, and it has the values of the rows that are there.
 */
export const resolveLookupColumn = (field: string): LookupColumn => {
  const suffix = `_${shortHashOf(field)}`
  const name = `${LOOKUP_PREFIX}${toNamePart(field)}`
  return {
    field,
    name: `${name.slice(0, MAX_NAME_LENGTH - suffix.length)}${suffix}`,
    expression: `unhex(json_unquote(json_extract(lookups, '$.${lookupKeyOf(field)}')))`
  }
}

/**
 * Hashes what a workflow instance is looked up by. It has the state's exact name, as states can share a table.
 */
const hashLookup = (
  workflowStateName: string,
  field: string,
  value: string | number | boolean
): string => hashOf(workflowStateName, field, value)

const isLookupValue = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean'

/**
 * Hashes every field that a message could look the state up by, and not only those that one does now, so that a later
 * version of the workflow finds what this one saved. The database can't read them from the state itself: the JSON
 * functions of MySQL refuse one nested more than 100 levels, those of MariaDB more than 32, and both refuse text with half
 * a surrogate pair.
 */
const hashLookups = (workflowState: WorkflowState): Record<string, string> =>
  Object.fromEntries(
    Object.entries(workflowState).flatMap(([field, value]) =>
      isLookupValue(value)
        ? [
            [
              lookupKeyOf(field),
              hashLookup(workflowState.$name, field, value)
            ] as const
          ]
        : []
    )
  )

/**
 * Reads every workflow state of a type whose field has a value
 */
export const selectWorkflowState = async <TWorkflowState extends WorkflowState>(
  connection: Queryable,
  databaseName: string,
  {
    workflowStateType,
    field,
    value,
    includeCompleted
  }: WorkflowStateQuery<TWorkflowState>
): Promise<TWorkflowState[]> => {
  const { $name } = new workflowStateType()
  const { name, expression } = resolveLookupColumn(field)
  const select = async (lookup: string) =>
    run<({ data: string } & RowDataPacket)[]>(
      connection,
      `select data from ${qualifyName(databaseName, resolveTableName($name))}
        where ${lookup} = unhex(?)
          ${includeCompleted ? '' : `and status = '${WorkflowStatus.Running}'`}`,
      [hashLookup($name, field, value)]
    )
  const rows = await select(quoteName(name)).catch(async (error: unknown) => {
    // No workflow looks its state up by the field, so it has no index, such as when a test reads it
    if (hasErrorNumber(error, ErrorNumber.UnknownColumn)) {
      return select(expression)
    }
    throw error
  })
  return rows.map(({ data }) => JSON.parse(data) as TWorkflowState)
}

/**
 * What the columns of a workflow state's row are written with
 */
export interface WorkflowStateRow {
  version: number
  status: string
  lookups: string
  data: string
}

/**
 * Turns a workflow state into its row, with the next version
 * @throws WorkflowStateTooLarge if the server wouldn't accept it
 */
export const createRow = async (
  connection: Queryable,
  workflowState: WorkflowState
): Promise<WorkflowStateRow> => {
  const { $name, $workflowId, $version, $status: status } = workflowState
  const version = $version + 1
  const saved = { ...workflowState, $version: version }
  const lookups = JSON.stringify(hashLookups(saved))
  const data = JSON.stringify(saved)

  const size = Buffer.byteLength(data) + lookups.length
  await assertAllowedSize(
    connection,
    size,
    maxAllowedPacket =>
      new WorkflowStateTooLarge($name, $workflowId, size, maxAllowedPacket)
  )
  return { version, status, lookups, data }
}

/**
 * Inserts a new workflow state, or updates one that still has the version it was read with, storing it with the next. An
 * update leaves the key of a state that has one as it is.
 * @throws WorkflowStateVersionConflict if it was saved since it was read
 * @throws WorkflowStateTooLarge if the server wouldn't accept it
 */
export const saveWorkflowState = async (
  connection: Queryable,
  databaseName: string,
  workflowState: WorkflowState
): Promise<void> => {
  const { $name, $workflowId, $version: oldVersion } = workflowState
  const table = qualifyName(databaseName, resolveTableName($name))
  const { version, status, lookups, data } = await createRow(
    connection,
    workflowState
  )

  if (oldVersion === 0) {
    await run(
      connection,
      `insert into ${table} (id, version, status, lookups, data) values (?, ?, ?, ?, ?)`,
      [$workflowId, version, status, lookups, data]
    )
    return
  }
  const { affectedRows } = await run<ResultSetHeader>(
    connection,
    `update ${table} set version = ?, status = ?, lookups = ?, data = ?
      where id = ? and version = ?`,
    [version, status, lookups, data, $workflowId, oldVersion]
  )
  if (affectedRows === 0) {
    throw new WorkflowStateVersionConflict($name, $workflowId, oldVersion)
  }
}
