import {
  Logger,
  Milliseconds,
  PersistedWorkflow,
  ProvisionedResource,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  sleep,
  WorkflowKeysDuplicated
} from '@node-ts/bus-core'
import { RowDataPacket } from 'mysql2/promise'
import { DatabaseVersionNotSupported, TableLocked } from './error'
import { MysqlConnections } from './mysql-connections'
import { OUTGOING_MESSAGES_INDEX } from './mysql-outgoing-messages'
import { assertSettingsSupported } from './mysql-settings'
import {
  ErrorNumber,
  hasErrorNumber,
  MYSQL_PERSISTENCE_NAME,
  qualifyName,
  Queryable,
  quoteName,
  ROLLBACK,
  run
} from './mysql-sql'
import {
  describeKeyColumn,
  describeKeyIndex,
  findTablesWithKeyIndex,
  KEY_COLUMN_DEFINITION,
  KEY_COLUMN_NAME,
  KEY_INDEX_DEFINITION
} from './mysql-workflow-key'
import {
  LookupColumn,
  resolveLookupColumn,
  resolveTableName
} from './mysql-workflow-state'

/**
 * The table that stores messages to send later
 */
export const OUTGOING_MESSAGES_TABLE_NAME = 'bus_outgoing_messages'

/**
 * The table that records the messages each endpoint has handled with `withOutbox()`
 */
export const INBOX_TABLE_NAME = 'bus_inbox'

/**
 * Stands for the user the service runs as in the grants of the runtime permissions
 */
const RUNTIME_USER = '<runtime_user>'

/**
 * How long adding a column or index waits for the transactions that use the table. Everything else that uses the table
 * waits behind it, and by default the server lets it wait for a year.
 */
const LOCK_TIMEOUT_S = 2

const TRIES = 5

/**
 * How long everything that waited behind one try has before the next
 */
const RETRY_AFTER_MS: Milliseconds = 500

/**
 * How many times creating a table is tried when it deadlocks, and the longest wait before the second. Later ones are longer.
 */
const CREATE_TRIES = 10
const MAX_CREATE_RETRY_DELAY_MS: Milliseconds = 50

// Whatever the defaults of the server and database are. Text is compared by a hash of it, never by its collation.
const TABLE_OPTIONS =
  'engine = InnoDB, default character set utf8mb4 collate utf8mb4_bin'

/**
 * A table the persistence needs
 */
interface MysqlTable {
  name: string
  /**
   * What it stores, for the plan
   */
  stores: string
  /**
   * The SQL of its columns and keys
   */
  definition: string
  /**
   * What the service needs to be allowed to do with it
   */
  privileges: string
  /**
   * The names of its indexes, other than the primary key and those of lookups, and their columns
   */
  indexes: Record<string, string>
  /**
   * The columns that a field of a workflow state is looked up in, each with an index
   */
  lookups: LookupColumn[]
  /**
   * Whether it needs what keeps the keys of a workflow unique
   */
  hasKey: boolean
}

const OUTGOING_MESSAGES_TABLE: MysqlTable = {
  name: OUTGOING_MESSAGES_TABLE_NAME,
  stores: 'outgoing messages',
  definition: `
    id_hash binary(32) not null primary key,
    id longtext not null,
    kind varchar(16) not null,
    is_reply boolean not null,
    destination longtext,
    message_name longtext not null,
    message longtext not null,
    attributes longtext not null,
    headers longtext not null,
    due_at datetime(6) not null,
    available_at datetime(6) not null,
    attempts int not null default 0,
    refusals int not null default 0,
    last_refusal longtext,
    parked_at datetime(6),
    index ${OUTGOING_MESSAGES_INDEX} (is_reply, available_at)`,
  privileges: 'SELECT, INSERT, UPDATE, DELETE',
  indexes: { [OUTGOING_MESSAGES_INDEX]: 'is_reply, available_at' },
  lookups: [],
  hasKey: false
}

const INBOX_TABLE: MysqlTable = {
  name: INBOX_TABLE_NAME,
  stores: 'inbox records of handled messages',
  definition: `
    id_hash binary(32) not null primary key,
    endpoint longtext not null,
    message_id longtext not null,
    token char(36) not null,
    processed_at datetime(6) not null,
    index processed_at (processed_at)`,
  privileges: 'SELECT, INSERT, DELETE',
  indexes: { processed_at: 'processed_at' },
  lookups: [],
  hasKey: false
}

const toLookupDefinitions = ({ name, expression }: LookupColumn): string[] => [
  `${quoteName(name)} binary(32) generated always as (${expression}) virtual`,
  `index ${quoteName(name)} (${quoteName(name)})`
]

/**
 * Resolves the tables that a bus needs. States that share a table need the columns of them all, including that of a key.
 */
export const resolveTables = (workflows: PersistedWorkflow[]): MysqlTable[] => {
  const lookupsOfTables = new Map<string, Map<string, LookupColumn>>()
  const keyedTables = new Set<string>()
  for (const { workflowStateType, lookupFields, hasKey } of workflows) {
    const name = resolveTableName(new workflowStateType().$name)
    const lookups = lookupsOfTables.get(name) ?? new Map()
    lookupsOfTables.set(name, lookups)
    lookupFields
      .map(resolveLookupColumn)
      .forEach(lookup => lookups.set(lookup.name, lookup))
    if (hasKey) {
      keyedTables.add(name)
    }
  }
  return [
    OUTGOING_MESSAGES_TABLE,
    INBOX_TABLE,
    ...[...lookupsOfTables].map(([name, columns]): MysqlTable => {
      const lookups = [...columns.values()]
      const hasKey = keyedTables.has(name)
      return {
        name,
        stores: 'workflow state',
        definition: [
          `
    id char(36) not null primary key,
    version int not null,
    status varchar(32) not null,
    lookups longtext not null,
    data longtext not null`,
          ...lookups.flatMap(toLookupDefinitions),
          ...(hasKey ? [KEY_COLUMN_DEFINITION, KEY_INDEX_DEFINITION] : [])
        ].join(',\n    '),
        privileges: 'SELECT, INSERT, UPDATE',
        indexes: {},
        lookups,
        hasKey
      }
    })
  ]
}

/**
 * Lists what `provision()` creates, and what the service needs to be allowed to do with it
 */
export const createPlan = (
  databaseName: string,
  tables: MysqlTable[]
): ProvisioningPlan => ({
  adapter: MYSQL_PERSISTENCE_NAME,
  resources: [
    { type: 'mysql-database', name: databaseName },
    ...tables.flatMap(
      ({ name, stores, indexes, lookups, hasKey }): ProvisionedResource[] => {
        const table = qualifyName(databaseName, name)
        return [
          { type: 'mysql-table', name: table, properties: { stores } },
          ...Object.entries(indexes).map(([index, keys]) => ({
            type: 'mysql-index',
            name: index,
            properties: { table, keys }
          })),
          ...lookups.map(lookup => ({
            type: 'mysql-index',
            name: lookup.name,
            properties: {
              table,
              keys: `the virtual column of the same name, for the field ${lookup.field}`
            }
          })),
          ...(hasKey
            ? [
                {
                  type: 'mysql-column',
                  name: `${table}.${quoteName(KEY_COLUMN_NAME)}`,
                  properties: { table }
                },
                {
                  type: 'mysql-index',
                  name: KEY_COLUMN_NAME,
                  properties: { table, keys: KEY_COLUMN_NAME, unique: true }
                }
              ]
            : [])
        ]
      }
    )
  ],
  runtimePermissions: {
    format: 'sql',
    document: tables.map(
      ({ name, privileges }) =>
        `GRANT ${privileges} ON ${qualifyName(databaseName, name)} TO ${RUNTIME_USER};`
    )
  }
})

/**
 * What a database has of what a bus needs
 */
interface ExistingResources {
  hasDatabase: boolean
  /**
   * The name of each table, and of its columns and indexes after a dot
   */
  names: Set<string>
}

const findExisting = async (
  connection: Queryable,
  databaseName: string,
  tables: MysqlTable[]
): Promise<ExistingResources> => {
  const names = tables.map(({ name }) => name)
  const list = names.map(() => '?').join(', ')
  const databases = await run<RowDataPacket[]>(
    connection,
    'select schema_name as name from information_schema.schemata where schema_name = ?',
    [databaseName]
  )
  const rows = await run<({ name: string } & RowDataPacket)[]>(
    connection,
    `select table_name as name from information_schema.tables
        where table_schema = ? and table_name in (${list})
      union all
      select concat(table_name, '.', column_name) from information_schema.columns
        where table_schema = ? and table_name in (${list})
      union all
      select distinct concat(table_name, '.index.', index_name) from information_schema.statistics
        where table_schema = ? and table_name in (${list})`,
    [databaseName, ...names, databaseName, ...names, databaseName, ...names]
  )
  return {
    hasDatabase: databases.length > 0,
    names: new Set(rows.map(({ name }) => name))
  }
}

/**
 * Finds what the bus needs that doesn't exist, with read-only statements
 * @returns a description of each one that's missing
 */
export const findMissingResources = async (
  connection: Queryable,
  databaseName: string,
  tables: MysqlTable[]
): Promise<string[]> => {
  const { hasDatabase, names } = await findExisting(
    connection,
    databaseName,
    tables
  )
  if (!hasDatabase) {
    return [`MySQL database ${quoteName(databaseName)}`]
  }
  const missing = tables.flatMap(({ name, indexes, lookups }) => {
    const table = qualifyName(databaseName, name)
    if (!names.has(name)) {
      return [`MySQL table ${table}`]
    }
    return [...Object.keys(indexes), ...lookups.map(lookup => lookup.name)]
      .filter(index => !names.has(`${name}.index.${index}`))
      .map(index => `MySQL index ${quoteName(index)} of ${table}`)
  })
  return [
    ...missing,
    ...(await findMissingKeyResources(connection, databaseName, tables, names))
  ]
}

/**
 * Finds what keeps the keys of workflows unique that their tables lack. It looks at what the index is, not only its name.
 * @param names what the database has, from `findExisting`
 * @returns a description of each
 */
const findMissingKeyResources = async (
  connection: Queryable,
  databaseName: string,
  tables: MysqlTable[],
  names: Set<string>
): Promise<string[]> => {
  const keyedTables = tables
    .filter(({ name, hasKey }) => hasKey && names.has(name))
    .map(({ name }) => name)
  if (keyedTables.length === 0) {
    return []
  }
  const withIndex = await findTablesWithKeyIndex(
    connection,
    databaseName,
    keyedTables
  )
  return keyedTables.flatMap(name => {
    const table = qualifyName(databaseName, name)
    const missing: string[] = []
    if (!names.has(`${name}.${KEY_COLUMN_NAME}`)) {
      missing.push(describeKeyColumn(table))
    }
    if (!withIndex.has(name)) {
      const advice = names.has(`${name}.index.${KEY_COLUMN_NAME}`)
        ? ', whose name another index has: drop that one before you provision'
        : ''
      missing.push(`${describeKeyIndex(table)}${advice}`)
    }
    return missing
  })
}

/**
 * Creates the database and tables that don't exist, and adds indexes, and the columns of lookups and keys, to tables that
 * lack them. It looks before it changes anything, since even a statement that has nothing to do can wait for every transaction that
 * uses the table. Several processes can do it at once.
 * @throws ResourcesNotProvisioned if another index has the name of the one on a workflow's keys
 * @throws WorkflowKeysDuplicated if rows have the same key already
 * @throws TableLocked if transactions hold a table each time it tries
 */
export const createMissingResources = async (
  connections: MysqlConnections,
  logger: Logger,
  databaseName: string,
  tables: MysqlTable[]
): Promise<void> => {
  const connection = await connections.checkOut()
  try {
    await assertVersionSupported(connection)
    await assertSettingsSupported(connection)
    // Changing a table would commit a transaction that something else left open on a connection of the pool
    await run(connection, ROLLBACK)
    await run(
      connection,
      `set session autocommit = 1, lock_wait_timeout = ${LOCK_TIMEOUT_S}`
    )
    await run(connection, 'set session transaction read write')
    const { hasDatabase } = await findExisting(connection, databaseName, tables)
    if (!hasDatabase) {
      await create(
        connection,
        logger,
        `create database if not exists ${quoteName(databaseName)}`
      )
    }
    const { names } = await findExisting(connection, databaseName, tables)
    for (const { name, definition } of tables) {
      if (!names.has(name)) {
        await create(
          connection,
          logger,
          `create table if not exists ${qualifyName(databaseName, name)} (${definition}) ${TABLE_OPTIONS}`
        )
      }
    }
    // Another process may have created a table meanwhile, for a version with other lookups
    const created = await findExisting(connection, databaseName, tables)
    for (const { name, indexes, lookups, hasKey } of tables) {
      const table = qualifyName(databaseName, name)
      const addIndex = async (index: string, definition: string) => {
        if (!created.names.has(`${name}.index.${index}`)) {
          await alter(connection, logger, table, index, `add ${definition}`)
        }
      }
      for (const [index, keys] of Object.entries(indexes)) {
        await addIndex(index, `index ${quoteName(index)} (${keys})`)
      }
      for (const lookup of lookups) {
        const [column, index] = toLookupDefinitions(lookup)
        // One at a time, as MySQL would rebuild the table for both at once
        if (!created.names.has(`${name}.${lookup.name}`)) {
          await alter(
            connection,
            logger,
            table,
            lookup.name,
            `add column ${column}`
          )
        }
        await addIndex(lookup.name, index)
      }
      if (hasKey) {
        if (!created.names.has(`${name}.${KEY_COLUMN_NAME}`)) {
          await alter(
            connection,
            logger,
            table,
            KEY_COLUMN_NAME,
            `add column ${KEY_COLUMN_DEFINITION}`
          )
        }
        await addIndex(KEY_COLUMN_NAME, KEY_INDEX_DEFINITION).catch(
          (error: unknown) => {
            // Its message quotes a key
            throw hasErrorNumber(error, ErrorNumber.DuplicateEntry)
              ? new WorkflowKeysDuplicated(
                  MYSQL_PERSISTENCE_NAME,
                  table,
                  KEY_COLUMN_NAME
                )
              : error
          }
        )
      }
    }
    if (tables.some(({ hasKey }) => hasKey)) {
      // An index that was there may not be the right one, which would otherwise only be found once the service starts
      const provisioned = await findExisting(connection, databaseName, tables)
      const missing = await findMissingKeyResources(
        connection,
        databaseName,
        tables,
        provisioned.names
      )
      if (missing.length) {
        throw new ResourcesNotProvisioned(MYSQL_PERSISTENCE_NAME, missing)
      }
    }
  } finally {
    // The settings of its session are only for this
    connection.destroy()
  }
}

/**
 * Creates a database or table. Several processes that do so at once can deadlock in the server's own tables, and nothing is
 * kept of one that did, so it tries again.
 */
const create = async (
  connection: Queryable,
  logger: Logger,
  statement: string
): Promise<void> => {
  for (let tries = 1; ; tries++) {
    try {
      await run(connection, statement)
      return
    } catch (error) {
      if (
        tries === CREATE_TRIES ||
        !hasErrorNumber(error, ErrorNumber.Deadlock)
      ) {
        throw error
      }
      logger.debug(
        'Creating a database or table deadlocked, so it is tried again',
        { tries }
      )
    }
    // Not all at the same moment again
    await sleep(Math.random() * MAX_CREATE_RETRY_DELAY_MS * tries)
  }
}

const alter = async (
  connection: Queryable,
  logger: Logger,
  table: string,
  index: string,
  change: string
): Promise<void> => {
  for (let tries = 1; tries <= TRIES; tries++) {
    if (tries > 1) {
      await sleep(RETRY_AFTER_MS)
    }
    try {
      await run(connection, `alter table ${table} ${change}`)
      return
    } catch (error) {
      if (
        hasErrorNumber(
          error,
          ErrorNumber.DuplicateColumn,
          ErrorNumber.DuplicateIndex
        )
      ) {
        // Another process added it meanwhile
        return
      }
      if (
        !hasErrorNumber(
          error,
          ErrorNumber.LockWaitTimeout,
          ErrorNumber.Deadlock
        )
      ) {
        throw error
      }
      logger.warn(
        'Other transactions kept a table locked, so an index is not added to it yet',
        { table, index, attempt: tries, tries: TRIES }
      )
    }
  }
  throw new TableLocked(table, index, TRIES)
}

/**
 * The first versions with `skip locked`
 */
const FIRST_MYSQL_VERSION = [8, 0, 1]
const FIRST_MARIADB_VERSION = [10, 6, 0]

/**
 * Whether a server of a version can skip locked rows
 * @param version what `version()` returns, such as `8.4.13`, `10.11.20-MariaDB-ubu2204` or `8.0.mysql_aurora.3.08.0`
 */
export const isVersionSupported = (version: string): boolean => {
  const parts = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version)
  if (!parts) {
    return true
  }
  const first = /mariadb/i.test(version)
    ? FIRST_MARIADB_VERSION
    : FIRST_MYSQL_VERSION
  for (const [index, number] of first.entries()) {
    // One that isn't a number, as Aurora has, says nothing
    const actual = parts[index + 1] === undefined ? Infinity : +parts[index + 1]
    if (actual !== number) {
      return actual > number
    }
  }
  return true
}

/**
 * Checks that the database can claim stored messages
 * @throws DatabaseVersionNotSupported if it's too old
 */
export const assertVersionSupported = async (
  connection: Queryable
): Promise<void> => {
  const [{ version }] = await run<({ version: string } & RowDataPacket)[]>(
    connection,
    'select version() as version'
  )
  if (!isVersionSupported(version)) {
    throw new DatabaseVersionNotSupported(version)
  }
}
