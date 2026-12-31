import { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { MysqlConnections } from './mysql-connections'
import {
  ErrorNumber,
  hasErrorNumber,
  hashOf,
  INSERT,
  NOW,
  Queryable,
  run,
  toDateTime
} from './mysql-sql'

/**
 * A record in the inbox that an endpoint handled a message
 */
export interface InboxRecord {
  messageId: string
  /**
   * The hash of the endpoint and message id
   */
  idHash: string
  /**
   * Tells the record apart from one that another copy of the message made
   */
  token: string
}

/**
 * Records that an endpoint handled a message. While another transaction that hasn't ended has recorded it, the insert
 * waits for that transaction to end.
 * @returns the record, or `undefined` if the endpoint had already handled the message
 */
export const insertIncomingMessage = async (
  connection: Queryable,
  table: string,
  endpoint: string,
  messageId: string
): Promise<InboxRecord | undefined> => {
  const record = {
    messageId,
    idHash: hashOf(endpoint, messageId),
    token: randomUUID()
  }
  try {
    // Not "insert ignore", which would store what it can of a record with some other error. What "on duplicate key
    // update" returns depends on the settings of the connection.
    await run(
      connection,
      `${INSERT} into ${table} (id_hash, endpoint, message_id, token, processed_at)
        values (unhex(?), ?, ?, ?, ${NOW})`,
      [record.idHash, endpoint, messageId, record.token]
    )
    return record
  } catch (error) {
    // Only the statement failed. The transaction goes on.
    if (hasErrorNumber(error, ErrorNumber.DuplicateEntry)) {
      return undefined
    }
    throw error
  }
}

/**
 * Removes one record of a handled message that was kept although its transaction was rolled back, which is only possible
 * if a handler had committed it. It leaves one that another copy of the message has made since. Call it in a transaction.
 * @param mayStillCommit whether the server may still be running the transaction that made it. It then waits for that to
 * end, or for another copy that's being handled, so give the connection a limit for waiting on locks.
 * @returns whether it was there
 */
export const deleteIncomingMessage = async (
  connection: Queryable,
  table: string,
  { idHash, token }: InboxRecord,
  mayStillCommit: boolean
): Promise<boolean> => {
  if (!mayStillCommit) {
    // It's hardly ever there, and a delete would wait for a copy that's being handled now
    const kept = await run<RowDataPacket[]>(
      connection,
      `select 1 from ${table} where id_hash = unhex(?) and token = ?`,
      [idHash, token]
    )
    if (kept.length === 0) {
      return false
    }
  }
  const { affectedRows } = await run(
    connection,
    `delete from ${table} where id_hash = unhex(?) and token = ?`,
    [idHash, token]
  )
  return affectedRows > 0
}

/**
 * Removes up to `limit` records made before a time, by the index on it, so the statement is short and locks few rows
 * @returns how many it removed, which is none if the table doesn't exist
 */
export const deleteIncomingMessagesBefore = async (
  connections: MysqlConnections,
  table: string,
  before: Date,
  limit: number
): Promise<number> => {
  try {
    const { affectedRows } = await connections.inTransaction(async connection =>
      run<ResultSetHeader>(
        connection,
        `delete from ${table} where processed_at < ? order by processed_at limit ${Math.trunc(limit)}`,
        [toDateTime(before)]
      )
    )
    return affectedRows
  } catch (error) {
    if (
      hasErrorNumber(
        error,
        ErrorNumber.NoSuchTable,
        ErrorNumber.UnknownDatabase
      )
    ) {
      return 0
    }
    throw error
  }
}
