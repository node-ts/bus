import {
  OutgoingMessageRefusal,
  OutgoingMessageRefusalError,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery
} from '@node-ts/bus-core'
import { Queryable, queryStoredData } from './postgres-sql'

// None of these statements waits for a row that another transaction has locked: they skip it, since that transaction is
// changing it. Waiting could deadlock, as other statements, those of 2.0 included, lock several rows in any order.

/**
 * The rows that are parked. Claims never return them, since they compare `available_at` with a time, and read them last
 * in the index they use.
 */
const PARKED = `available_at = 'infinity' and failure is not null`

/**
 * A row of the outgoing messages table that's parked, as `pg` parses it
 */
interface ParkedRow {
  id: string
  message_name: string
  kind: ParkedOutgoingMessage['kind']
  due_at: Date
  attempts: number
  failure: {
    refusals: number
    error: OutgoingMessageRefusalError
    parkedAt: string
  }
}

/**
 * Replaces what Postgres can't store in `jsonb`: NUL characters, and halves of surrogate pairs
 */
const toStorable = (text: string): string =>
  text.toWellFormed().replaceAll('\0', '\uFFFD')

/**
 * Counts refusals of claimed messages in one statement, and parks those that reach the limit
 * @returns the ids of the messages it parked
 */
export const recordRefusals = async (
  postgres: Queryable,
  table: string,
  refusals: OutgoingMessageRefusal[],
  parkAfterRefusals: number
): Promise<string[]> => {
  if (refusals.length === 0) {
    return []
  }
  const rows = refusals.map(({ id, attempts, error }) => ({
    id,
    attempts,
    error: { name: toStorable(error.name), message: toStorable(error.message) }
  }))
  // Read from the row that's updated, so a refusal another process has just recorded is counted too
  const count = `(coalesce((outgoing.failure->>'refusals')::integer, 0) + 1)`
  // Matching the attempts leaves a message alone if another process has claimed it since. One that's skipped because
  // it's locked is only not counted this time.
  const result = await queryStoredData(
    postgres,
    `
      with refused as (
        select outgoing.id, claimed.error
        from ${table} as outgoing
        join jsonb_to_recordset($1::jsonb) as claimed (id text, attempts integer, error jsonb)
          on outgoing.id = claimed.id and outgoing.attempts = claimed.attempts
        where outgoing.available_at <> 'infinity'
        for update of outgoing skip locked
      )
      update ${table} as outgoing
      set
        failure = jsonb_build_object('refusals', ${count}, 'error', refused.error, 'refusedAt', now())
          || case when ${count} >= $2::bigint then jsonb_build_object('parkedAt', now()) else '{}' end,
        available_at = case when ${count} >= $2::bigint then 'infinity' else outgoing.available_at end
      from refused
      where outgoing.id = refused.id
      returning outgoing.id, outgoing.available_at = 'infinity' as parked;`,
    [JSON.stringify(rows), parkAfterRefusals]
  )
  return (result.rows as { id: string; parked: boolean }[])
    .filter(({ parked }) => parked)
    .map(({ id }) => id)
}

/**
 * Reads a page of the parked messages, ordered by id, without their bodies, attributes and addresses
 */
export const selectParkedMessages = async (
  postgres: Queryable,
  table: string,
  { ids, messageName, limit, after }: ParkedOutgoingMessagesQuery
): Promise<ParkedOutgoingMessage[]> => {
  // Each kind has an index of its own, which only a query of that kind uses
  const selectKind = (kindPredicate: string) => `
    select id, message->>'$name' as message_name, kind, due_at, attempts, failure
    from ${table}
    where ${PARKED}
      and ${kindPredicate}
      and ($1::text[] is null or id = any($1::text[]))
      and ($2::text is null or message->>'$name' = $2::text)
      and ($3::text is null or id > $3::text)`
  const result = await postgres.query(
    `
      ${selectKind(`kind <> 'reply'`)}
      union all
      ${selectKind(`kind = 'reply'`)}
      order by id
      limit $4;`,
    [ids ?? null, messageName ?? null, after ?? null, limit]
  )
  return (result.rows as ParkedRow[]).map(row => ({
    id: row.id,
    messageName: row.message_name,
    kind: row.kind,
    dueAt: row.due_at,
    parkedAt: new Date(row.failure.parkedAt),
    refusals: row.failure.refusals,
    attempts: row.attempts,
    error: row.failure.error
  }))
}

/**
 * Changes the rows of `ids` that are parked, and returns their ids. When two operators choose the same messages, each
 * is changed by one of them.
 */
const changeParked = async (
  postgres: Queryable,
  table: string,
  ids: string[],
  change: string
): Promise<string[]> => {
  if (ids.length === 0) {
    return []
  }
  const result = await postgres.query(
    `
      with parked as (
        select id from ${table}
        where id = any($1::text[]) and ${PARKED}
        for update skip locked
      )
      ${change}
      returning outgoing.id;`,
    [ids]
  )
  return (result.rows as { id: string }[]).map(({ id }) => id)
}

/**
 * Makes parked messages claimable straight away, by the database's clock, and forgets their refusals
 * @returns the ids of those that were parked
 */
export const replayParkedMessages = async (
  postgres: Queryable,
  table: string,
  ids: string[]
): Promise<string[]> =>
  changeParked(
    postgres,
    table,
    ids,
    `update ${table} as outgoing
      set available_at = now(), failure = null
      from parked
      where outgoing.id = parked.id`
  )

/**
 * Deletes parked messages
 * @returns the ids of those that were parked
 */
export const deleteParkedMessages = async (
  postgres: Queryable,
  table: string,
  ids: string[]
): Promise<string[]> =>
  changeParked(
    postgres,
    table,
    ids,
    `delete from ${table} as outgoing
      using parked
      where outgoing.id = parked.id`
  )
