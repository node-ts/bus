import {
  BeginTransactionOptions,
  ClaimOutgoingMessagesOptions,
  closeOrDestroy,
  DisposeOptions,
  InsertWorkflowStateOptions,
  Logger,
  OutgoingMessage,
  OutgoingMessageClaim,
  OutgoingMessageRefusal,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery,
  PersistedWorkflow,
  Persistence,
  PersistenceDependencies,
  PersistenceInitializationOptions,
  PersistenceProvisionOptions,
  PersistenceTransaction,
  ProvisionedResource,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  WorkflowState,
  WorkflowStateNameReserved,
  WorkflowStateQuery,
  WorkflowStateVersionConflict
} from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { createHash } from 'node:crypto'
import { escapeIdentifier, escapeLiteral, Pool, QueryResult } from 'pg'
import { assertStorable, isStorable } from './assert-storable'
import { PostgresConfiguration } from './postgres-configuration'
import { PostgresConnections, queryableOf } from './postgres-connections'
import {
  describeFailureColumn,
  ensureFailureColumnExists,
  FAILURE_COLUMN_NAME,
  hasFailureColumn,
  withFailureColumn
} from './postgres-failure-column'
import {
  deleteParkedMessages,
  recordRefusals,
  replayParkedMessages,
  selectParkedMessages
} from './postgres-parked-messages'
import {
  InboxRecord,
  PostgresPersistenceTransaction,
  TransactionOperations
} from './postgres-persistence-transaction'
import { findSchema } from './postgres-settings'
import { PostgresSockets } from './postgres-sockets'
import {
  assertValidSchemaName,
  connectWith,
  createIfMissing,
  isUndefinedTableError,
  logIdleConnectionErrors,
  Queryable,
  queryStoredData,
  relationNames,
  RUNTIME_ROLE,
  selectTime
} from './postgres-sql'
import { TRANSPORT_RELATION_NAMES } from './postgres-transport-tables'
import {
  ensureKeyResourcesExist,
  findMissingKeyResources,
  insertWithKey,
  KEY_COLUMN_NAME,
  KEY_INDEX_PREDICATE,
  KeyedTable
} from './postgres-workflow-key'

/**
 * The name of the field that stores workflow state as JSON in the database row.
 */
const WORKFLOW_DATA_FIELD_NAME = 'data'

/**
 * The longest identifier postgres stores (`NAMEDATALEN - 1`). Longer ones are truncated.
 */
const IDENTIFIER_MAX_BYTES = 63

/**
 * How many hex characters of the full name's hash a shortened index name keeps
 */
const INDEX_NAME_HASH_LENGTH = 12

/**
 * The table, in the configured schema, that stores messages sent with `deliverAfter` or `deliverAt`
 */
const OUTGOING_MESSAGES_TABLE_NAME = 'outgoing_messages'

/**
 * The rows of the outgoing messages table that are replies. It's written into claims as a literal, since Postgres only
 * uses a partial index for a query whose predicate it can match.
 */
const REPLIES_PREDICATE = `kind = 'reply'`

/**
 * The rows of the outgoing messages table that are sends and publishes
 */
const SENDS_PREDICATE = `kind <> 'reply'`

/**
 * The partial indexes on `available_at` of the outgoing messages table. Replies have their own, so a claim of sends
 * and publishes never reads through replies that can't be delivered, or the other way round.
 */
const OUTGOING_MESSAGES_INDEXES = [
  {
    name: `${OUTGOING_MESSAGES_TABLE_NAME}_available_at_idx`,
    predicate: SENDS_PREDICATE
  },
  {
    name: `${OUTGOING_MESSAGES_TABLE_NAME}_replies_available_at_idx`,
    predicate: REPLIES_PREDICATE
  }
]

/**
 * The table, in the configured schema, that records the messages each endpoint has handled with `withOutbox()`
 */
const INBOX_TABLE_NAME = 'inbox'

/**
 * The index on `processed_at` of the inbox table, which old records are removed by
 */
const INBOX_INDEX_NAME = `${INBOX_TABLE_NAME}_processed_at_idx`

/**
 * The names a workflow state's table can't have, with the class that uses each. Those of the transport are reserved
 * whether or not it shares the schema: neither knows about the other, and the persistence is provisioned first, so it
 * can't tell from the database that the transport is about to use a name.
 */
const RESERVED_NAMES = new Map([
  ...relationNames(
    [OUTGOING_MESSAGES_TABLE_NAME, INBOX_TABLE_NAME],
    [...OUTGOING_MESSAGES_INDEXES.map(({ name }) => name), INBOX_INDEX_NAME]
  ).map(name => [name, 'PostgresPersistence'] as const),
  ...TRANSPORT_RELATION_NAMES.map(name => [name, 'PostgresTransport'] as const)
])

/**
 * A row of the outgoing messages table, as a claim reads it
 */
interface OutgoingMessageRow {
  id: string
  kind: OutgoingMessage['kind']
  destination: string | null
  message: object
  attributes: OutgoingMessage['attributes']
  headers: OutgoingMessage['headers']
  /**
   * In milliseconds since 1970
   */
  due_at: number
  attempts: number
}

/**
 * Stores outgoing messages in one statement, leaving any whose id is already stored as it is. A message is first
 * claimable at its due time, or when its lease ends, `leaseMs` after it's stored by the database's clock, if that's
 * later.
 * @returns the ids of the messages that were already stored
 */
const insertOutgoingMessages = async (
  postgres: Queryable,
  table: string,
  outgoingMessages: OutgoingMessage[]
): Promise<string[]> => {
  if (outgoingMessages.length === 0) {
    return []
  }
  outgoingMessages.forEach(({ message, attributes, headers, destination }) =>
    assertStorable(
      'PostgresPersistence',
      (message as Message).$name,
      attributes,
      headers,
      {
        body: message,
        'return address': destination
      }
    )
  )
  // Passed as one JSON parameter, so any number of messages is one statement
  const rows = outgoingMessages.map(
    ({
      id,
      kind,
      destination,
      message,
      attributes,
      headers,
      dueAt,
      leaseMs
    }) => ({
      id,
      kind,
      destination: destination ?? null,
      message,
      attributes,
      headers,
      due_at: dueAt.toISOString(),
      lease_ms: leaseMs ?? null
    })
  )
  const result = await queryStoredData(
    postgres,
    `
    insert into ${table} (id, kind, destination, message, attributes, headers, due_at, available_at, attempts)
    select id, kind, destination, message, attributes, headers, due_at,
      -- A lease runs from now by the database's clock, which claims compare with
      case
        when lease_ms is null then due_at
        else greatest(due_at, clock_timestamp() + make_interval(secs => lease_ms / 1000))
      end,
      0
    from jsonb_to_recordset($1::jsonb) as stored (
      id text,
      kind text,
      destination text,
      message jsonb,
      attributes jsonb,
      headers jsonb,
      due_at timestamptz,
      lease_ms double precision
    )
    on conflict (id) do nothing
    returning id;`,
    [JSON.stringify(rows)]
  )
  const storedIds = new Set(
    (result.rows as { id: string }[]).map(row => row.id)
  )
  return outgoingMessages.map(({ id }) => id).filter(id => !storedIds.has(id))
}

/**
 * Claims the replies, or the sends and publishes, that are claimable at `now`, or at the database's clock when it isn't
 * given, in one statement. Each claim adds one to a message's attempts and leases it for `leaseMs` times its attempts,
 * up to `maxLeaseMs`.
 */
const claimOutgoingMessages = async (
  postgres: Queryable,
  table: string,
  { limit, leaseMs, maxLeaseMs, replies, now }: ClaimOutgoingMessagesOptions
): Promise<OutgoingMessage[]> => {
  // skip locked lets several processes claim at once without waiting on, or returning, each other's rows. Leased
  // rows have a later available_at, so they don't slow the index scan down as they pile up.
  const result = await queryStoredData(
    postgres,
    `
    with claimable as (
      select id
      from ${table}
      where available_at <= coalesce($1::timestamptz, now())
        and ${replies ? REPLIES_PREDICATE : SENDS_PREDICATE}
      order by available_at
      limit $2
      for update skip locked
    )
    update ${table} as outgoing
    set
      attempts = outgoing.attempts + 1,
      available_at = coalesce($1::timestamptz, now())
        + make_interval(
          secs => least($3::double precision * (outgoing.attempts + 1), $4::double precision) / 1000
        )
    from claimable
    where outgoing.id = claimable.id
    returning outgoing.id, outgoing.kind, outgoing.destination, outgoing.message, outgoing.attributes,
      outgoing.headers, ${selectTime('outgoing.due_at')} as due_at, outgoing.attempts;`,
    [now ?? null, limit, leaseMs, maxLeaseMs]
  )
  return (result.rows as OutgoingMessageRow[]).map((row): OutgoingMessage => ({
    id: row.id,
    kind: row.kind,
    ...(row.destination === null ? {} : { destination: row.destination }),
    message: row.message,
    attributes: row.attributes,
    headers: row.headers,
    dueAt: new Date(row.due_at),
    attempts: row.attempts
  }))
}

/**
 * Records that an endpoint handled a message. While another transaction that hasn't ended has recorded it, the insert
 * waits on the primary key until that transaction ends, then does nothing if it was committed.
 * @returns the record, or `undefined` if the endpoint had already handled the message
 */
const insertIncomingMessage = async (
  postgres: Queryable,
  table: string,
  endpoint: string,
  messageId: string
): Promise<InboxRecord | undefined> => {
  // on conflict do nothing, since a unique violation would fail the statement and roll back the transaction
  const { rows } = await postgres.query<{ processed_at: string }>(
    `
    insert into ${table} (endpoint, message_id, processed_at)
    values ($1, $2, clock_timestamp())
    on conflict (endpoint, message_id) do nothing
    returning processed_at::text;`,
    [endpoint, messageId]
  )
  return rows.length === 1
    ? { endpoint, messageId, processedAt: rows[0].processed_at }
    : undefined
}

/**
 * Removes one record of a handled message, unless another copy of the message has made its own since
 * @returns whether it was there
 */
const deleteIncomingMessage = async (
  postgres: Queryable,
  table: string,
  { endpoint, messageId, processedAt }: InboxRecord
): Promise<boolean> => {
  const result = await postgres.query(
    `
    delete from ${table}
    where endpoint = $1 and message_id = $2 and processed_at = $3::timestamptz;`,
    [endpoint, messageId, processedAt]
  )
  return result.rowCount === 1
}

/**
 * How long removing a record on another connection waits for a transaction that's replacing it. The server only ends one
 * whose connection was lost once it notices.
 */
const REMOVAL_LOCK_TIMEOUT = '5s'

/**
 * Does what `deleteIncomingMessage` does on a connection that isn't in a transaction, and doesn't wait for long
 */
const deleteIncomingMessageElsewhere = async (
  postgres: PostgresConnections,
  table: string,
  { endpoint, messageId, processedAt }: InboxRecord
): Promise<void> => {
  // The setting only lasts for this statement, which is a transaction of its own
  await postgres.query(
    `
    delete from ${table} using (
      select set_config('lock_timeout', '${REMOVAL_LOCK_TIMEOUT}', true) as value
    ) as lock_timeout
    where endpoint = $1 and message_id = $2 and processed_at = $3::timestamptz
      and lock_timeout.value is not null;`,
    [endpoint, messageId, processedAt]
  )
}

/**
 * An index this persistence creates on a workflow table
 */
interface WorkflowIndex {
  /**
   * The fields the index is named after
   */
  nameFields: string[]
  /**
   * The SQL list of the columns or expressions in the index
   */
  keys: string
  /**
   * The SQL predicate of a partial index
   */
  predicate?: string
  /**
   * Each key as postgres deparses it, used to recognise an existing index
   */
  deparsedKeys: string[]
}

/**
 * The schema and table that store one type of workflow state
 */
interface WorkflowTable {
  /**
   * The unquoted schema name
   */
  schemaName: string
  /**
   * The unquoted table name
   */
  tableName: string
  /**
   * The quoted, schema-qualified table name for use in SQL
   */
  qualifiedName: string
}

/**
 * Stores workflow state, and messages sent with `deliverAfter` or `deliverAt`, in Postgres. Delayed delivery needs
 * Postgres 9.6 or later.
 *
 * It supports `withOutbox()`: each message is handled in a transaction on a client checked out of the pool, which
 * handlers can write their own data in with `postgresTransaction(ctx)`. The client is held until the transaction is
 * committed or rolled back, so give the pool more connections than the bus' concurrency.
 *
 * When an idle connection of the pool it makes is lost, it logs a warning. A pool passed in needs an `error` listener
 * of its own, or losing one ends the process.
 */
export class PostgresPersistence implements Persistence {
  /**
   * What it stores is kept in Postgres, so it survives a restart
   */
  readonly durable = true
  private logger: Logger
  private readonly postgres: PostgresConnections
  private readonly sockets = new PostgresSockets()

  /**
   * @param configuration the schema and connection
   * @param postgres a pool to use instead of one made from `connection`. Give it an `error` listener, and TCP keepalive.
   */
  constructor(
    private readonly configuration: PostgresConfiguration,
    postgres?: Pool
  ) {
    const pool =
      postgres ?? new Pool(this.sockets.track(configuration.connection))
    if (!postgres) {
      // Added with the pool, so it never has a connection without it, and kept while dispose() closes them
      logIdleConnectionErrors(pool, () => this.logger)
    }
    this.postgres = new PostgresConnections(pool, () => this.logger)
  }

  prepare(dependencies: PersistenceDependencies): void {
    this.logger = dependencies.loggerFactory(
      '@node-ts/bus-postgres:postgres-persistence'
    )
  }

  /**
   * Checks, unless `verifyResources` is off, that the schema, the outgoing messages and inbox tables and their
   * indexes, and the table and indexes of each workflow exist, by looking their names up with `to_regclass`. When the
   * bus parks messages, it also checks the column that takes, and for a workflow with a key, the column and unique index
   * that keep it unique. It creates nothing.
   * @param options the workflows of the bus, and whether to check their tables exist
   * @throws InvalidSchemaName if `schemaName` is empty
   * @throws WorkflowStateNameReserved if a workflow state would be stored in a table the bus uses itself
   * @throws ResourcesNotProvisioned if the schema, a table or an index doesn't exist
   * @throws DatabaseSettingNotSupported if the pool's connections have a setting that would change the text that's stored
   * @throws the error of pg or Node.js if it can't connect, with what to check in its message and `help`
   */
  async initialize(options: PersistenceInitializationOptions): Promise<void> {
    this.logger.info('Initializing postgres persistence...')
    assertValidSchemaName(this.configuration.schemaName)
    assertStateNamesNotReserved(
      options.workflows,
      this.configuration.schemaName
    )
    if (options.verifyResources) {
      const missingResources = await this.findMissingResources(options)
      if (missingResources.length) {
        throw new ResourcesNotProvisioned(
          'PostgresPersistence',
          missingResources
        )
      }
    }
    this.logger.info('Postgres persistence initialized')
  }

  /**
   * Creates the schema, the outgoing messages table with an index on when each message is next available for replies and
   * another for the rest, the inbox
   * table that records the messages each endpoint has handled with `withOutbox()`, with an index on when each was
   * recorded, and for
   * each workflow state a table with an `(id, version)` index and a partial index on each field its messages look it
   * up by. Each is only created if it doesn't exist, and it's safe to run from several processes at once.
   *
   * The outgoing messages table of 2.0 lacks a column that parking messages needs. It's only added to an existing table
   * for a bus that parks messages, since that locks the table for a moment. In the same way, only the table of a workflow
   * whose `startedBy` has a mapping gets a column for its key, with a unique index, whose creation stops writes to the
   * table while Postgres reads it.
   *
   * It needs permission to create the schema (or to create in it, if it exists) and tables in it.
   * @param options the workflows of the bus, and whether it's a dry run
   * @returns the schema, tables and indexes, and the grants the persistence needs at runtime
   * @throws InvalidSchemaName if `schemaName` is empty
   * @throws WorkflowStateNameReserved if a workflow state would be stored in a table the bus uses itself
   * @throws OutgoingMessagesTableLocked if a column has to be added, and transactions that use the table don't end
   * @throws ResourcesNotProvisioned if the index on a workflow's keys is there, but isn't unique, covers other rows or isn't
   * finished
   * @throws WorkflowKeysDuplicated if that index can't be made because instances have the same key already
   * @throws WorkflowTableLocked if a workflow's table needs what keeps its keys unique, and transactions that use it don't
   * end
   * @throws the error of pg or Node.js if it can't connect, with what to check in its message and `help`
   */
  async provision(
    options: PersistenceProvisionOptions
  ): Promise<ProvisioningPlan> {
    const { schemaName } = this.configuration
    assertValidSchemaName(schemaName)
    assertStateNamesNotReserved(options.workflows, schemaName)
    const workflowTables = options.workflows.map(workflow => ({
      table: resolveWorkflowTable(
        new workflow.workflowStateType().$name,
        schemaName
      ),
      indexes: resolveWorkflowIndexes(workflow.lookupFields),
      hasKey: workflow.hasKey ?? false
    }))
    const plan: ProvisioningPlan = {
      adapter: 'PostgresPersistence',
      resources: [
        { type: 'postgres-schema', name: schemaName },
        {
          type: 'postgres-table',
          name: this.outgoingMessagesTable(),
          properties: { stores: 'outgoing messages' }
        },
        ...(options.parking
          ? [
              {
                type: 'postgres-column',
                name: `${this.outgoingMessagesTable()}.${escapeIdentifier(FAILURE_COLUMN_NAME)}`,
                properties: { table: this.outgoingMessagesTable() }
              }
            ]
          : []),
        ...OUTGOING_MESSAGES_INDEXES.map(({ name, predicate }) => ({
          type: 'postgres-index',
          name,
          properties: {
            table: this.outgoingMessagesTable(),
            keys: 'available_at',
            predicate
          }
        })),
        {
          type: 'postgres-table',
          name: this.inboxTable(),
          properties: { stores: 'inbox records of handled messages' }
        },
        {
          type: 'postgres-index',
          name: INBOX_INDEX_NAME,
          properties: { table: this.inboxTable(), keys: 'processed_at' }
        },
        ...workflowTables.flatMap(({ table, indexes, hasKey }) => [
          {
            type: 'postgres-table',
            name: table.qualifiedName,
            properties: { stores: 'workflow state' }
          },
          ...indexes.map((index): ProvisionedResource => ({
            type: 'postgres-index',
            name: resolveIndexName(table, ...index.nameFields),
            properties: {
              table: table.qualifiedName,
              keys: index.keys,
              ...(index.predicate ? { predicate: index.predicate } : {})
            }
          })),
          ...(hasKey
            ? [
                {
                  type: 'postgres-column',
                  name: `${table.qualifiedName}.${escapeIdentifier(KEY_COLUMN_NAME)}`,
                  properties: { table: table.qualifiedName }
                },
                {
                  type: 'postgres-index',
                  name: resolveKeyIndexName(table),
                  properties: {
                    table: table.qualifiedName,
                    keys: KEY_COLUMN_NAME,
                    predicate: KEY_INDEX_PREDICATE,
                    unique: true
                  }
                }
              ]
            : [])
        ])
      ],
      runtimePermissions: {
        format: 'sql',
        document: [
          `GRANT USAGE ON SCHEMA ${escapeIdentifier(schemaName)} TO ${RUNTIME_ROLE};`,
          `GRANT SELECT, INSERT, UPDATE, DELETE ON ${this.outgoingMessagesTable()} TO ${RUNTIME_ROLE};`,
          `GRANT SELECT, INSERT, DELETE ON ${this.inboxTable()} TO ${RUNTIME_ROLE};`,
          ...[
            ...new Set(workflowTables.map(({ table }) => table.qualifiedName))
          ].map(
            qualifiedName =>
              `GRANT SELECT, INSERT, UPDATE ON ${qualifiedName} TO ${RUNTIME_ROLE};`
          )
        ]
      }
    }
    if (options.dryRun) {
      return plan
    }

    this.logger.info('Provisioning postgres persistence', {
      resources: plan.resources.length
    })
    await connectWith('PostgresPersistence', this.postgres.pool, async () =>
      this.ensureSchemaExists(schemaName)
    )
    await this.ensureOutgoingMessagesTableExists()
    if (options.parking) {
      await ensureFailureColumnExists(
        this.postgres,
        this.logger,
        this.outgoingMessagesTable()
      )
    }
    await this.ensureInboxTableExists()
    for (const { table, indexes, hasKey } of workflowTables) {
      await this.ensureTableExists(table)
      await Promise.all(
        indexes.map(async index => this.ensureIndexExists(table, index))
      )
      if (hasKey) {
        await ensureKeyResourcesExist(
          this.postgres,
          this.logger,
          resolveKeyedTable(table)
        )
      }
    }
    return plan
  }

  /**
   * Ends the pool, including one that was passed in
   * @param options once its signal is aborted, it destroys the connections of a pool it made. It can't destroy those of one
   * that was passed in, so it only stops waiting for them.
   */
  async dispose(options?: DisposeOptions): Promise<void> {
    this.logger.info('Disposing postgres persistence...')
    await closeOrDestroy(
      async () => {
        await this.postgres.pool.end()
        await this.sockets.closed()
      },
      () => this.sockets.destroy(),
      options?.signal
    )
    this.logger.info('Postgres persistence disposed')
  }

  async getWorkflowState<TWorkflowState extends WorkflowState>(
    query: WorkflowStateQuery<TWorkflowState>
  ): Promise<TWorkflowState[]> {
    return this.queryWorkflowState(this.postgres, query)
  }

  async saveWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType
  ): Promise<void> {
    await this.writeWorkflowState(this.postgres, workflowState)
  }

  async insertWorkflowState<WorkflowStateType extends WorkflowState>(
    workflowState: WorkflowStateType,
    options: InsertWorkflowStateOptions
  ): Promise<void> {
    await this.writeNewWorkflowState(this.postgres, workflowState, options)
  }

  async storeOutgoingMessages(
    outgoingMessages: OutgoingMessage[]
  ): Promise<string[]> {
    this.logger.debug('Storing outgoing messages', {
      numMessages: outgoingMessages.length
    })
    return insertOutgoingMessages(
      this.postgres,
      this.outgoingMessagesTable(),
      outgoingMessages
    )
  }

  /**
   * Claims due messages, comparing times with the database's clock unless `now` is given
   */
  async claimDueOutgoingMessages(
    options: ClaimOutgoingMessagesOptions
  ): Promise<OutgoingMessage[]> {
    const claimed = await claimOutgoingMessages(
      this.postgres,
      this.outgoingMessagesTable(),
      options
    )
    if (claimed.length > 0) {
      this.logger.debug('Claimed due outgoing messages', {
        numMessages: claimed.length
      })
    }
    // The update doesn't keep the order of the select
    return claimed.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
  }

  async deleteOutgoingMessages(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return
    }
    this.logger.debug('Deleting outgoing messages', { numMessages: ids.length })
    await this.postgres.query(
      `delete from ${this.outgoingMessagesTable()} where id = any($1::text[]);`,
      [ids]
    )
  }

  async releaseOutgoingMessages(claims: OutgoingMessageClaim[]): Promise<void> {
    if (claims.length === 0) {
      return
    }
    this.logger.debug('Releasing outgoing messages', {
      numMessages: claims.length
    })
    // It was due when it was claimed, so its due time makes it claimable straight away, whatever the clock says.
    // Matching the attempts leaves a message alone if another process has claimed it since.
    const table = this.outgoingMessagesTable()
    await this.postgres.query(
      `
      update ${table} as outgoing
      set available_at = outgoing.due_at, attempts = greatest(outgoing.attempts - 1, 0)
      from jsonb_to_recordset($1::jsonb) as claimed (id text, attempts integer)
      where outgoing.id = claimed.id and outgoing.attempts = claimed.attempts;`,
      [JSON.stringify(claims)]
    )
  }

  async recordRefusedOutgoingMessages(
    refusals: OutgoingMessageRefusal[],
    parkAfterRefusals: number
  ): Promise<string[]> {
    const table = this.outgoingMessagesTable()
    return withFailureColumn(table, async () =>
      recordRefusals(this.postgres, table, refusals, parkAfterRefusals)
    )
  }

  /**
   * Reads parked messages. Like replaying and removing them, it can be called without `initialize()`.
   * @throws ResourcesNotProvisioned if the table was provisioned before 2.1, and not since for a bus that parks messages
   */
  async listParkedOutgoingMessages(
    query: ParkedOutgoingMessagesQuery
  ): Promise<ParkedOutgoingMessage[]> {
    return this.withParkedMessages(async table =>
      selectParkedMessages(this.postgres, table, query)
    )
  }

  async replayParkedOutgoingMessages(ids: string[]): Promise<string[]> {
    return this.withParkedMessages(async table =>
      replayParkedMessages(this.postgres, table, ids)
    )
  }

  async removeParkedOutgoingMessages(ids: string[]): Promise<string[]> {
    return this.withParkedMessages(async table =>
      deleteParkedMessages(this.postgres, table, ids)
    )
  }

  /**
   * Removes up to `limit` inbox records made before a time, comparing it with when the database recorded them. There's
   * nothing to remove when the inbox table doesn't exist.
   */
  async removeIncomingMessagesBefore(
    before: Date,
    limit: number
  ): Promise<number> {
    const table = this.inboxTable()
    let result: QueryResult
    try {
      // One batch through the processed_at index, so each statement is short and holds few locks
      result = await this.postgres.query(
        `
        delete from ${table}
        where ctid in (
          select ctid from ${table} where processed_at < $1 limit $2
        );`,
        [before, limit]
      )
    } catch (error) {
      if (!isUndefinedTableError(error)) {
        throw error
      }
      this.logger.debug(
        'The inbox table does not exist, so there are no inbox records to remove',
        { table }
      )
      return 0
    }
    const removed = result.rowCount ?? 0
    this.logger.debug('Removed old inbox records', { numRecords: removed })
    return removed
  }

  /**
   * Checks a client out of the pool and begins a transaction on it, which holds the client until it's committed or
   * rolled back. Handlers read the client with `postgresTransaction(ctx)`.
   * @param options with `timeoutMs`, Postgres 9.6 or later closes the connection, which rolls the transaction back, once it has
   * waited that long for the next statement
   * @returns the transaction
   */
  async beginTransaction(
    options?: BeginTransactionOptions
  ): Promise<PersistenceTransaction> {
    const { client, stopListening } =
      await this.postgres.checkOutForTransaction()
    // Read committed, whatever the database's default, so the inbox's insert waits for another copy's transaction
    // and then skips it, where a stricter level fails it with a serialization error
    const begin = `begin isolation level read committed${
      options?.timeoutMs === undefined
        ? ''
        : // Only for this transaction. Handlers with withOutbox() may wait for something else for longer.
          `; set local idle_in_transaction_session_timeout = ${Math.ceil(options.timeoutMs)}`
    }`
    try {
      await client.query(begin)
    } catch (error) {
      // Destroys the client rather than returning a broken connection to the pool
      stopListening()
      client.release(error as Error)
      throw error
    }
    this.logger.debug('Began transaction')
    const postgres = queryableOf(client)
    const inboxTable = this.inboxTable()
    const operations: TransactionOperations = {
      getWorkflowState: async query => this.queryWorkflowState(postgres, query),
      saveWorkflowState: async workflowState =>
        this.writeWorkflowState(postgres, workflowState),
      insertWorkflowState: async (workflowState, insertOptions) =>
        this.writeNewWorkflowState(postgres, workflowState, insertOptions),
      storeOutgoingMessages: async outgoingMessages =>
        insertOutgoingMessages(
          postgres,
          this.outgoingMessagesTable(),
          outgoingMessages
        ),
      recordIncomingMessage: async (endpoint, messageId) =>
        insertIncomingMessage(postgres, inboxTable, endpoint, messageId),
      removeIncomingMessage: async record =>
        deleteIncomingMessage(postgres, inboxTable, record),
      removeIncomingMessageElsewhere: async record =>
        deleteIncomingMessageElsewhere(this.postgres, inboxTable, record),
      beginAgain: async record => {
        await client.query(begin)
        // A delete and an insert, since the runtime role may not update the inbox
        if (
          record &&
          (await deleteIncomingMessage(postgres, inboxTable, record))
        ) {
          await insertIncomingMessage(
            postgres,
            inboxTable,
            record.endpoint,
            record.messageId
          )
        }
      }
    }
    return new PostgresPersistenceTransaction(
      client,
      this.logger,
      operations,
      options?.messageName,
      stopListening
    )
  }

  private async queryWorkflowState<TWorkflowState extends WorkflowState>(
    postgres: Queryable,
    {
      workflowStateType,
      field,
      value,
      includeCompleted
    }: WorkflowStateQuery<TWorkflowState>
  ): Promise<TWorkflowState[]> {
    this.logger.debug('Getting workflow state', {
      workflowStateName: workflowStateType.name
    })
    if (!isStorable(value)) {
      // No stored field has it, and the query would fail each time the message is retried
      return []
    }
    const workflowStateName = new workflowStateType().$name
    const { qualifiedName } = resolveWorkflowTable(
      workflowStateName,
      this.configuration.schemaName
    )

    // The field is inlined as a literal rather than bound so the expression matches the secondary index
    const workflowStateField = resolveWorkflowStateField(field)
    const statusFilter = includeCompleted
      ? ''
      : `and ${WORKFLOW_DATA_FIELD_NAME}->>'$status' = 'running'`
    // Different workflow states can resolve to the same table, so only rows of this state match
    const query = `
      select
        ${WORKFLOW_DATA_FIELD_NAME}
      from
        ${qualifiedName}
      where
        (${workflowStateField}) is not null
        and (${workflowStateField}::text) = ($1::jsonb #>> '{}')
        and jsonb_typeof(${WORKFLOW_DATA_FIELD_NAME}->${escapeLiteral(field)}) = jsonb_typeof($1::jsonb)
        and ${WORKFLOW_DATA_FIELD_NAME}->>'$name' = $2
        ${statusFilter}
    `
    this.logger.debug('Querying workflow state', { query })

    // As JSON, so a number is compared as Postgres writes it, and only with numbers
    const results = await postgres.query(query, [
      JSON.stringify(value),
      workflowStateName
    ])

    this.logger.debug('Got workflow state', {
      resultsCount: results.rows.length
    })

    const rows = results.rows as [
      { [WORKFLOW_DATA_FIELD_NAME]: TWorkflowState | undefined }
    ]

    // The bus restores the classes of the state with its own serializer and message types
    return rows
      .map(row => row[WORKFLOW_DATA_FIELD_NAME])
      .filter(workflowState => workflowState !== undefined)
  }

  private async writeWorkflowState<WorkflowStateType extends WorkflowState>(
    postgres: Queryable,
    workflowState: WorkflowStateType
  ): Promise<void> {
    this.logger.debug('Saving workflow state', {
      workflowStateName: workflowState.$name,
      id: workflowState.$workflowId
    })
    const { qualifiedName } = resolveWorkflowTable(
      workflowState.$name,
      this.configuration.schemaName
    )

    const oldVersion = workflowState.$version
    const newVersion = oldVersion + 1
    const plainWorkflowState = {
      ...workflowState,
      $version: newVersion
    }

    await this.upsertWorkflowState(
      postgres,
      qualifiedName,
      workflowState,
      plainWorkflowState,
      newVersion
    )
  }

  /**
   * Inserts a workflow state under its key
   * @throws WorkflowKeyConflict if another state has it
   * @throws WorkflowKeyHeld if a transaction that doesn't end soon does
   */
  private async writeNewWorkflowState(
    postgres: Queryable,
    workflowState: WorkflowState,
    options: InsertWorkflowStateOptions
  ): Promise<void> {
    const { $name, $workflowId, $version } = workflowState
    this.logger.debug('Inserting new workflow state with a key', {
      workflowStateName: $name,
      id: $workflowId
    })
    await insertWithKey(
      postgres,
      resolveKeyedTable(
        resolveWorkflowTable($name, this.configuration.schemaName)
      ),
      { ...workflowState, $version: $version + 1 },
      options
    )
  }

  /**
   * Runs a statement on parked messages, which may be the first that connects
   */
  private async withParkedMessages<TResult>(
    statement: (table: string) => Promise<TResult>
  ): Promise<TResult> {
    assertValidSchemaName(this.configuration.schemaName)
    const table = this.outgoingMessagesTable()
    return withFailureColumn(table, async () =>
      connectWith('PostgresPersistence', this.postgres.pool, async () =>
        statement(table)
      )
    )
  }

  private outgoingMessagesTable(): string {
    return `${escapeIdentifier(this.configuration.schemaName)}.${escapeIdentifier(OUTGOING_MESSAGES_TABLE_NAME)}`
  }

  private async ensureOutgoingMessagesTableExists(): Promise<void> {
    const table = this.outgoingMessagesTable()
    const tableSql = `
      create table if not exists ${table} (
        id text not null primary key,
        kind text not null,
        destination text,
        message jsonb not null,
        attributes jsonb not null,
        headers jsonb not null,
        due_at timestamptz not null,
        available_at timestamptz not null,
        attempts integer not null default 0,
        ${FAILURE_COLUMN_NAME} jsonb
      );
    `
    this.logger.debug('Ensuring outgoing messages table exists', {
      sql: tableSql
    })
    await this.createIfMissing(tableSql)
    for (const { name, predicate } of OUTGOING_MESSAGES_INDEXES) {
      const indexSql = `
      DO
      $$
      BEGIN
        IF to_regclass(${escapeLiteral(`${escapeIdentifier(this.configuration.schemaName)}.${escapeIdentifier(name)}`)}) IS NULL THEN
          CREATE INDEX ${escapeIdentifier(name)} ON ${table} (available_at) WHERE ${predicate};
        END IF;
      END
      $$;
    `
      this.logger.debug('Ensuring outgoing messages index exists', {
        sql: indexSql
      })
      await this.createIfMissing(indexSql)
    }
  }

  private inboxTable(): string {
    return `${escapeIdentifier(this.configuration.schemaName)}.${escapeIdentifier(INBOX_TABLE_NAME)}`
  }

  private async ensureInboxTableExists(): Promise<void> {
    const table = this.inboxTable()
    const indexName = INBOX_INDEX_NAME
    const tableSql = `
      create table if not exists ${table} (
        endpoint text not null,
        message_id text not null,
        processed_at timestamptz not null,
        primary key (endpoint, message_id)
      );
    `
    this.logger.debug('Ensuring inbox table exists', { sql: tableSql })
    await this.createIfMissing(tableSql)
    const indexSql = `
      DO
      $$
      BEGIN
        IF to_regclass(${escapeLiteral(`${escapeIdentifier(this.configuration.schemaName)}.${escapeIdentifier(indexName)}`)}) IS NULL THEN
          CREATE INDEX ${escapeIdentifier(indexName)} ON ${table} (processed_at);
        END IF;
      END
      $$;
    `
    this.logger.debug('Ensuring inbox index exists', { sql: indexSql })
    await this.createIfMissing(indexSql)
  }

  private async ensureSchemaExists(schema: string): Promise<void> {
    const sql = `create schema if not exists ${escapeIdentifier(schema)};`
    this.logger.debug('Ensuring workflow schema exists', { sql })
    await this.createIfMissing(sql)
  }

  private async ensureTableExists(table: WorkflowTable): Promise<void> {
    const sql = `
      create table if not exists ${table.qualifiedName} (
        id uuid not null primary key,
        version integer not null,
        ${WORKFLOW_DATA_FIELD_NAME} jsonb not null
      );
    `
    this.logger.debug('Ensuring postgres table for workflow state exists', {
      sql
    })
    await this.createIfMissing(sql)
  }

  /**
   * Finds what the bus needs that doesn't exist: the schema, the outgoing messages and inbox tables and their indexes,
   * and the
   * table and indexes of each workflow. An index made by an earlier version under its legacy name counts.
   * @returns a description of each one that's missing
   */
  private async findMissingResources({
    workflows,
    parking
  }: PersistenceInitializationOptions): Promise<string[]> {
    const { schemaName } = this.configuration
    if (!(await findSchema('PostgresPersistence', this.postgres, schemaName))) {
      return [`Postgres schema ${escapeIdentifier(schemaName)}`]
    }

    const qualify = (name: string) =>
      `${escapeIdentifier(schemaName)}.${escapeIdentifier(name)}`
    // A relation is found by its name, or for an index, also by an index earlier versions created under its legacy
    // name with the same keys, which provisioning reuses
    const relations: {
      description: string
      name: string
      legacyIndexMatches?: string
    }[] = [
      {
        description: `Postgres table ${this.outgoingMessagesTable()}`,
        name: this.outgoingMessagesTable()
      },
      ...OUTGOING_MESSAGES_INDEXES.map(({ name }) => ({
        description: `Postgres index ${qualify(name)}`,
        name: qualify(name)
      })),
      {
        description: `Postgres table ${this.inboxTable()}`,
        name: this.inboxTable()
      },
      {
        description: `Postgres index ${qualify(INBOX_INDEX_NAME)}`,
        name: qualify(INBOX_INDEX_NAME)
      },
      ...workflows.flatMap(({ workflowStateType, lookupFields }) => {
        const table = resolveWorkflowTable(
          new workflowStateType().$name,
          schemaName
        )
        return [
          {
            description: `Postgres table ${table.qualifiedName}`,
            name: table.qualifiedName
          },
          ...resolveWorkflowIndexes(lookupFields).map(index => {
            const indexName = qualify(
              resolveIndexName(table, ...index.nameFields)
            )
            return {
              description: `Postgres index ${indexName}`,
              name: indexName,
              legacyIndexMatches: resolveLegacyIndexMatches(table, index)
            }
          })
        ]
      })
    ]
    const result = await this.postgres.query(
      'select name from unnest($1::text[]) as name where to_regclass(name) is not null;',
      [relations.map(({ name }) => name)]
    )
    const existing = new Set(
      (result.rows as { name: string }[]).map(({ name }) => name)
    )
    const missing: string[] = []
    for (const relation of relations) {
      if (existing.has(relation.name)) {
        continue
      }
      if (relation.legacyIndexMatches) {
        const legacy = await this.postgres.query(
          `select ${relation.legacyIndexMatches} as matches;`
        )
        if ((legacy.rows as { matches: boolean }[])[0]?.matches) {
          continue
        }
      }
      missing.push(relation.description)
    }
    const table = this.outgoingMessagesTable()
    if (
      parking &&
      existing.has(table) &&
      !(await hasFailureColumn(this.postgres, table))
    ) {
      missing.push(describeFailureColumn(table))
    }
    for (const { workflowStateType, hasKey } of workflows) {
      if (hasKey) {
        missing.push(
          ...(await findMissingKeyResources(
            this.postgres,
            resolveKeyedTable(
              resolveWorkflowTable(new workflowStateType().$name, schemaName)
            )
          ))
        )
      }
    }
    return [...new Set(missing)]
  }

  private async ensureIndexExists(
    table: WorkflowTable,
    index: WorkflowIndex
  ): Promise<void> {
    const indexName = resolveIndexName(table, ...index.nameFields)
    // Earlier versions gave every index its legacy name, which postgres truncated to 63 bytes.
    // An index with the same keys under that truncated name is reused rather than duplicated.
    const legacyIndexMatches = resolveLegacyIndexMatches(table, index)
    const legacyIndexCheck = legacyIndexMatches
      ? `AND NOT ${legacyIndexMatches}`
      : ''
    const predicate = index.predicate ? `WHERE ${index.predicate}` : ''
    // Support Postgres 9.4+
    const sql = `
      DO
      $$
      BEGIN
        IF to_regclass(${resolveQualifiedIndexLiteral(table, indexName)}) IS NULL
          ${legacyIndexCheck}
        THEN
          CREATE INDEX ${escapeIdentifier(indexName)}
          ON ${table.qualifiedName} (${index.keys})
          ${predicate};
        END IF;
      END
      $$;
    `
    this.logger.debug('Ensuring index exists', { sql })
    await this.createIfMissing(sql)
  }

  private async createIfMissing(sql: string): Promise<void> {
    await createIfMissing(this.postgres, this.logger, sql)
  }

  private async upsertWorkflowState(
    postgres: Queryable,
    tableName: string,
    { $name, $workflowId: workflowId, $version: oldVersion }: WorkflowState,
    plainWorkflowState: object,
    newVersion: number
  ): Promise<void> {
    if (oldVersion === 0) {
      this.logger.debug('Inserting new workflow state', {
        tableName,
        workflowId,
        oldVersion,
        newVersion
      })

      // This is a new workflow, so just insert the data
      await queryStoredData(
        postgres,
        `
        insert into ${tableName} (
          id,
          version,
          ${WORKFLOW_DATA_FIELD_NAME}
        ) values (
          $1,
          $2,
          $3
        );`,
        [workflowId, newVersion, JSON.stringify(plainWorkflowState)]
      )
    } else {
      this.logger.debug('Updating existing workflow state', {
        tableName,
        workflowId,
        oldVersion,
        newVersion
      })

      // This is an existing workflow, so update the data
      const result = await queryStoredData(
        postgres,
        `
        update
          ${tableName}
        set
          version = $1,
          ${WORKFLOW_DATA_FIELD_NAME} = $2
        where
          id = $3
          and version = $4;`,
        [newVersion, JSON.stringify(plainWorkflowState), workflowId, oldVersion]
      )

      if (result.rowCount === 0) {
        throw new WorkflowStateVersionConflict($name, workflowId, oldVersion)
      }
    }
  }
}

/**
 * Resolves the indexes of a workflow table: its `(id, version)` index, and a partial index on each field its
 * messages look it up by
 */
const resolveWorkflowIndexes = (lookupFields: string[]): WorkflowIndex[] => {
  const primaryIndex: WorkflowIndex = {
    nameFields: ['id', 'version'],
    keys: 'id, version',
    deparsedKeys: ['id', 'version']
  }

  const secondaryIndexes = lookupFields.map((workflowField): WorkflowIndex => {
    const workflowStateField = resolveWorkflowStateField(workflowField)
    return {
      nameFields: [workflowField],
      keys: `(${workflowStateField})`,
      predicate: `(${workflowStateField}) is not null`,
      deparsedKeys: [deparseWorkflowStateField(workflowField)]
    }
  })
  return [primaryIndex, ...secondaryIndexes]
}

/**
 * Resolves a SQL expression that's true when an index earlier versions created under its legacy name, which
 * postgres truncated to 63 bytes, exists on the table with the same keys, so it's reused rather than duplicated
 * @returns the expression, or `undefined` when the index' name is its legacy name
 */
const resolveLegacyIndexMatches = (
  table: WorkflowTable,
  index: WorkflowIndex
): string | undefined => {
  const legacyIndexName = resolveLegacyIndexName(table, ...index.nameFields)
  if (resolveIndexName(table, ...index.nameFields) === legacyIndexName) {
    return undefined
  }
  return `EXISTS (
    SELECT 1 FROM pg_index
    WHERE
      indexrelid = to_regclass(${resolveQualifiedIndexLiteral(table, legacyIndexName)})
      AND indrelid = to_regclass(${escapeLiteral(table.qualifiedName)})
      AND indisvalid
      AND indnatts = ${index.deparsedKeys.length}
      ${index.deparsedKeys
        .map(
          (deparsedKey, i) =>
            `AND pg_get_indexdef(indexrelid, ${i + 1}, false) = ${escapeLiteral(deparsedKey)}`
        )
        .join('\n')}
  )`
}

/**
 * Throws if the table of a workflow state would have a name that the persistence or the transport uses
 * @throws WorkflowStateNameReserved
 */
const assertStateNamesNotReserved = (
  workflows: PersistedWorkflow[],
  schemaName: string
): void => {
  for (const { workflowStateType } of workflows) {
    const { $name } = new workflowStateType()
    const { tableName, qualifiedName } = resolveWorkflowTable($name, schemaName)
    const reservedFor = RESERVED_NAMES.get(tableName)
    if (reservedFor) {
      throw new WorkflowStateNameReserved($name, qualifiedName, reservedFor)
    }
  }
}

/**
 * Resolves the schema and legal table name that store a type of workflow state
 */
const resolveWorkflowTable = (
  workflowStateName: string,
  schemaName: string
): WorkflowTable => {
  const invalidPostgresCharacters = /[^0-9a-zA-Z_.-]/g
  const normalizedTableName = workflowStateName
    .replace(invalidPostgresCharacters, '')
    .toLowerCase()
  const tableName = toSnakeCase(normalizedTableName)
  return {
    schemaName,
    tableName,
    qualifiedName: `${escapeIdentifier(schemaName)}.${escapeIdentifier(tableName)}`
  }
}

/**
 * Converts pascal to snake case
 * @example MyTableName => my_table_name
 */
const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, c => `_${c.toLowerCase()}`)

/**
 * Resolves the name earlier versions gave an index. Postgres truncates it to
 * `IDENTIFIER_MAX_BYTES` when it's longer.
 */
const resolveLegacyIndexName = (
  table: WorkflowTable,
  ...fields: string[]
): string => `${table.schemaName}_${table.tableName}_${fields.join('_')}_idx`

/**
 * Resolves the unquoted name of an index from the fields contained in that index. A name that
 * fits in a postgres identifier is kept as it was. A longer one is truncated and ends with a hash
 * of the full name, so indexes on different fields never truncate to the same name.
 * @example resolveIndexName(table, 'id', 'version') => 'workflows_my_state_id_version_idx'
 */
const resolveIndexName = (
  table: WorkflowTable,
  ...fields: string[]
): string => {
  const legacyIndexName = resolveLegacyIndexName(table, ...fields)
  if (Buffer.byteLength(legacyIndexName) <= IDENTIFIER_MAX_BYTES) {
    return legacyIndexName
  }
  const hash = createHash('sha256')
    .update(legacyIndexName)
    .digest('hex')
    .substring(0, INDEX_NAME_HASH_LENGTH)
  const suffix = `_${hash}_idx`
  const prefix = truncateToBytes(
    legacyIndexName,
    IDENTIFIER_MAX_BYTES - Buffer.byteLength(suffix)
  )
  return `${prefix}${suffix}`
}

/**
 * Resolves the unquoted name of the unique index on the keys of a workflow. No field of a state starts with `$` other than
 * the bus' own, so it can't be the name of the index on a field.
 */
const resolveKeyIndexName = (table: WorkflowTable): string =>
  resolveIndexName(table, '$key')

const resolveKeyedTable = (table: WorkflowTable): KeyedTable => {
  const indexName = resolveKeyIndexName(table)
  return {
    table: table.qualifiedName,
    indexName: escapeIdentifier(indexName),
    qualifiedIndexName: `${escapeIdentifier(table.schemaName)}.${escapeIdentifier(indexName)}`
  }
}

/**
 * Truncates a string to at most `maxBytes` bytes of UTF-8 without splitting a character
 */
const truncateToBytes = (value: string, maxBytes: number): string => {
  let result = ''
  for (const character of value) {
    if (Buffer.byteLength(result + character) > maxBytes) {
      break
    }
    result += character
  }
  return result
}

/**
 * Resolves a SQL string literal of the schema-qualified index name, as accepted by `to_regclass`
 */
const resolveQualifiedIndexLiteral = (
  table: WorkflowTable,
  indexName: string
): string =>
  escapeLiteral(
    `${escapeIdentifier(table.schemaName)}.${escapeIdentifier(indexName)}`
  )

/**
 * Resolves the SQL expression that reads a workflow state field as text
 */
const resolveWorkflowStateField = (field: string): string =>
  `${WORKFLOW_DATA_FIELD_NAME}->>${escapeLiteral(field)}`

/**
 * Resolves how postgres deparses an index key on a workflow state field, as returned by
 * `pg_get_indexdef(index, column, false)` with `standard_conforming_strings` on
 */
const deparseWorkflowStateField = (field: string): string =>
  `((${WORKFLOW_DATA_FIELD_NAME} ->> '${field.replace(/'/g, "''")}'::text))`
