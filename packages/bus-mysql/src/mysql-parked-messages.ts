import {
  OutgoingMessageRefusal,
  OutgoingMessageRefusalError,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery
} from '@node-ts/bus-core'
import { RowDataPacket } from 'mysql2/promise'
import { PARKED_UNTIL } from './mysql-outgoing-messages'
import {
  fromDateTime,
  hashList,
  hashOf,
  NOW,
  Queryable,
  run,
  selectDateTime
} from './mysql-sql'

// None of these statements waits for a row that another transaction has locked: they skip it, since that transaction is
// changing it. Call those that change something in a transaction.

/**
 * The rows that are parked, by the index that claims use
 */
const PARKED = `is_reply in (0, 1) and available_at = ${PARKED_UNTIL} and parked_at is not null`

/**
 * Counts refusals of claimed messages, parks those that reach the limit, and returns their ids
 */
export const recordRefusals = async (
  connection: Queryable,
  table: string,
  refusals: OutgoingMessageRefusal[],
  parkAfterRefusals: number
): Promise<string[]> => {
  const refusalOf = new Map(refusals.map(refusal => [refusal.id, refusal]))
  // One that's skipped because it's locked is only not counted this time
  const rows = await run<
    ({ id: string; attempts: number; refusals: number } & RowDataPacket)[]
  >(
    connection,
    `select id, attempts, refusals from ${table}
      where id_hash in ${hashList(refusals.map(({ id }) => hashOf(id)))} and parked_at is null
      for update skip locked`
  )
  const parkedIds: string[] = []
  for (const row of rows) {
    const { attempts, error } = refusalOf.get(row.id)!
    if (row.attempts !== attempts) {
      // Another process has claimed it since
      continue
    }
    const count = row.refusals + 1
    const isParked = count >= parkAfterRefusals
    await run(
      connection,
      `update ${table}
        set refusals = ?, last_refusal = ?${isParked ? `, parked_at = ${NOW}, available_at = ${PARKED_UNTIL}` : ''}
        where id_hash = unhex(?)`,
      [
        count,
        JSON.stringify({ name: error.name, message: error.message }),
        hashOf(row.id)
      ]
    )
    if (isParked) {
      parkedIds.push(row.id)
    }
  }
  return parkedIds
}

type ParkedRow = RowDataPacket & {
  id: string
  message_name: string
  kind: ParkedOutgoingMessage['kind']
  due_at: string
  parked_at: string
  attempts: number
  refusals: number
  last_refusal: string
}

/**
 * Reads a page of the parked messages, ordered by the hash of their id, without their bodies, attributes and addresses
 */
export const selectParkedMessages = async (
  connection: Queryable,
  table: string,
  { ids, messageName, limit, after }: ParkedOutgoingMessagesQuery
): Promise<ParkedOutgoingMessage[]> => {
  if (ids?.length === 0) {
    return []
  }
  const rows = await run<ParkedRow[]>(
    connection,
    `select id, message_name, kind, ${selectDateTime('due_at')}, ${selectDateTime('parked_at')},
        attempts, refusals, last_refusal
      from ${table}
      where ${PARKED}
        ${ids ? `and id_hash in ${hashList(ids.map(id => hashOf(id)))}` : ''}
        ${after === undefined ? '' : `and id_hash > x'${hashOf(after)}'`}
        ${messageName === undefined ? '' : 'and cast(message_name as binary) = cast(? as binary)'}
      order by id_hash
      limit ${Math.trunc(limit)}`,
    messageName === undefined ? [] : [messageName]
  )
  return rows.map(row => ({
    id: row.id,
    messageName: row.message_name,
    kind: row.kind,
    dueAt: fromDateTime(row.due_at),
    parkedAt: fromDateTime(row.parked_at),
    refusals: row.refusals,
    attempts: row.attempts,
    error: JSON.parse(row.last_refusal) as OutgoingMessageRefusalError
  }))
}

/**
 * Makes a function that changes the rows of `ids` that are parked, and returns their ids. When two operators choose the
 * same messages, each is changed by one of them.
 * @param change the start of a statement on a table, up to its condition
 */
const changeParked =
  (change: (table: string) => string) =>
  async (
    connection: Queryable,
    table: string,
    ids: string[]
  ): Promise<string[]> => {
    if (ids.length === 0) {
      return []
    }
    const rows = await run<({ id: string } & RowDataPacket)[]>(
      connection,
      `select id from ${table}
        where id_hash in ${hashList(ids.map(id => hashOf(id)))} and parked_at is not null
        for update skip locked`
    )
    if (rows.length === 0) {
      return []
    }
    const parkedIds = rows.map(({ id }) => id)
    await run(
      connection,
      `${change(table)} where id_hash in ${hashList(parkedIds.map(id => hashOf(id)))}`
    )
    return parkedIds
  }

/**
 * Makes parked messages claimable straight away, by the database's clock, and forgets their refusals
 */
export const replayParkedMessages = changeParked(
  table =>
    `update ${table} set available_at = ${NOW}, parked_at = null, refusals = 0, last_refusal = null`
)

/**
 * Deletes parked messages
 */
export const deleteParkedMessages = changeParked(
  table => `delete from ${table}`
)
