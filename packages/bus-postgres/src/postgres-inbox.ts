import { setTimeout as sleep } from 'node:timers/promises'
import { PostgresConnections } from './postgres-connections'
import { Queryable } from './postgres-sql'

/**
 * A record in the inbox that an endpoint handled a message
 */
export interface InboxRecord {
  endpoint: string
  messageId: string
  /**
   * When it was made, in microseconds since 1970, which a `Date` doesn't have. It tells the record apart from one that
   * another copy of the message made.
   */
  processedAt: string
}

/**
 * Whether a record was removed, and if not, what the last attempt failed with
 */
export interface InboxRecordRemoval {
  isRemoved: boolean
  error?: unknown
}

/**
 * Reads `processed_at` as `InboxRecord` has it. As text, it could name a time zone that Postgres reads back as another one,
 * and connections can have different settings.
 */
const PROCESSED_AT = '(extract(epoch from processed_at) * 1000000)::bigint'

/**
 * How long removing a record on another connection waits for a transaction that's replacing it. The server only ends one
 * whose connection was lost once it notices.
 */
const REMOVAL_LOCK_TIMEOUT = '5s'

/**
 * How long removing a record on another connection is tried again for, such as while the server restarts. The message being
 * handled waits for it, so it's shorter than the time that a bus takes to stop.
 */
const REMOVAL_TIMEOUT_MS = 20_000

const MIN_REMOVAL_DELAY_MS = 100
const MAX_REMOVAL_DELAY_MS = 1_000

const keyOf = ({
  endpoint,
  messageId
}: Pick<InboxRecord, 'endpoint' | 'messageId'>): string =>
  JSON.stringify([endpoint, messageId])

/**
 * The table that records which messages each endpoint has handled
 */
export class PostgresInbox {
  /**
   * Records of attempts that failed, which a handler committed and which haven't been removed. There are only ever as many
   * as messages were being handled when a connection was lost.
   */
  private readonly kept = new Map<string, InboxRecord>()

  /**
   * @param connections the pool of the persistence
   * @param table returns the table's qualified name
   */
  constructor(
    private readonly connections: PostgresConnections,
    private readonly table: () => string
  ) {}

  /**
   * Records that an endpoint handled a message. While another transaction that hasn't ended has recorded it, this waits
   * until that ends, then does nothing if it was committed. The record of an attempt that failed is replaced.
   * @param postgres the client of the message's transaction
   * @returns the record, or `undefined` if the endpoint had already handled the message
   */
  async record(
    postgres: Queryable,
    endpoint: string,
    messageId: string
  ): Promise<InboxRecord | undefined> {
    const key = keyOf({ endpoint, messageId })
    // Read first, as it can be removed on another connection at any time
    const kept = this.kept.get(key)
    const record = await this.insert(postgres, endpoint, messageId)
    if (record || !kept) {
      return record
    }
    if (!(await this.remove(postgres, kept))) {
      this.kept.delete(key)
    }
    // Still does nothing if another copy of the message made the record that's there
    return this.insert(postgres, endpoint, messageId)
  }

  /**
   * Removes a record, unless another copy of the message has made its own since
   * @param postgres the client of the message's transaction
   * @returns whether it was there
   */
  async remove(
    postgres: Queryable,
    { endpoint, messageId, processedAt }: InboxRecord
  ): Promise<boolean> {
    const result = await postgres.query(
      `
      delete from ${this.table()}
      where endpoint = $1 and message_id = $2 and ${PROCESSED_AT} = $3::bigint;`,
      [endpoint, messageId, processedAt]
    )
    return result.rowCount === 1
  }

  /**
   * Removes the record of an attempt that failed on another connection than its own, which is lost. The server may be away
   * too, so it's tried for a while. Until it's done, a retry of the message in this process replaces the record.
   */
  async removeElsewhere(record: InboxRecord): Promise<InboxRecordRemoval> {
    const removal: InboxRecordRemoval = { isRemoved: false }
    this.kept.set(keyOf(record), record)
    let isOver = false
    const tryUntilOver = async () => {
      let delayMs = MIN_REMOVAL_DELAY_MS
      while (!isOver) {
        try {
          await this.removeOnPool(record)
          removal.isRemoved = true
          this.forget(record)
          return
        } catch (error) {
          removal.error = error
        }
        if (this.connections.pool.ending) {
          return
        }
        await sleep(delayMs)
        delayMs = Math.min(delayMs * 2, MAX_REMOVAL_DELAY_MS)
      }
    }
    let timeout: NodeJS.Timeout | undefined
    // An attempt can wait for much longer for a server that doesn't answer
    await Promise.race([
      tryUntilOver(),
      new Promise<void>(resolve => {
        timeout = setTimeout(resolve, REMOVAL_TIMEOUT_MS)
      })
    ])
    clearTimeout(timeout)
    isOver = true
    return removal
  }

  private async insert(
    postgres: Queryable,
    endpoint: string,
    messageId: string
  ): Promise<InboxRecord | undefined> {
    // on conflict do nothing, since a unique violation would fail the statement and roll back the transaction
    const { rows } = await postgres.query<{ processed_at: string }>(
      `
      insert into ${this.table()} (endpoint, message_id, processed_at)
      values ($1, $2, clock_timestamp())
      on conflict (endpoint, message_id) do nothing
      returning ${PROCESSED_AT}::text as processed_at;`,
      [endpoint, messageId]
    )
    return rows.length === 1
      ? { endpoint, messageId, processedAt: rows[0].processed_at }
      : undefined
  }

  /**
   * Does what `remove` does on a connection that isn't in a transaction, and doesn't wait for long for another one
   */
  private async removeOnPool({
    endpoint,
    messageId,
    processedAt
  }: InboxRecord): Promise<void> {
    // The setting only lasts for this statement, which is a transaction of its own
    await this.connections.query(
      `
      delete from ${this.table()} using (
        select set_config('lock_timeout', '${REMOVAL_LOCK_TIMEOUT}', true) as value
      ) as lock_timeout
      where endpoint = $1 and message_id = $2 and ${PROCESSED_AT} = $3::bigint
        and lock_timeout.value is not null;`,
      [endpoint, messageId, processedAt]
    )
  }

  private forget(record: InboxRecord): void {
    const key = keyOf(record)
    // A later attempt can have left another one
    if (this.kept.get(key) === record) {
      this.kept.delete(key)
    }
  }
}
