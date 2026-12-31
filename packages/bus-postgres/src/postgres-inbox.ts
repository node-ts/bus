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
 * Reads `processed_at` as `InboxRecord` has it. As text, it could name a time zone that Postgres reads back as another one,
 * and connections can have different settings.
 */
const PROCESSED_AT = '(extract(epoch from processed_at) * 1000000)::bigint'

/**
 * Records that an endpoint handled a message. While another transaction that hasn't ended has recorded it, this waits until
 * that ends, then does nothing if it was committed.
 * @returns the record, or `undefined` if the endpoint had already handled the message
 */
export const insertIncomingMessage = async (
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
      returning ${PROCESSED_AT}::text as processed_at;`,
    [endpoint, messageId]
  )
  return rows.length === 1
    ? { endpoint, messageId, processedAt: rows[0].processed_at }
    : undefined
}

/**
 * Removes one record of a handled message that was kept although its transaction was rolled back, which is only possible if
 * a handler had committed it. It leaves one that another copy of the message has made since.
 * @returns whether it was there
 */
export const deleteIncomingMessage = async (
  postgres: Queryable,
  table: string,
  { endpoint, messageId, processedAt }: InboxRecord
): Promise<boolean> => {
  const { rowCount } = await postgres.query(
    `
      delete from ${table}
      where endpoint = $1 and message_id = $2 and ${PROCESSED_AT} = $3::bigint;`,
    [endpoint, messageId, processedAt]
  )
  return rowCount === 1
}
