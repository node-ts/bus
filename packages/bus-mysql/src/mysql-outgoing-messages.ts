import {
  ClaimOutgoingMessagesOptions,
  MessageNotSendable,
  OutgoingMessage,
  OutgoingMessageClaim
} from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import {
  ALWAYS_ALLOWED_BYTES,
  assertAllowedSize,
  ErrorNumber,
  fromDateTime,
  hasErrorNumber,
  hashList,
  hashOf,
  INSERT,
  MYSQL_PERSISTENCE_NAME,
  NOW,
  Queryable,
  run,
  selectDateTime,
  toDateTime
} from './mysql-sql'

/**
 * The index that claims go through. Replies are in a part of it of their own, so a claim of sends and publishes never
 * reads through replies that can't be delivered, or the other way round.
 */
export const OUTGOING_MESSAGES_INDEX = 'available_at'

/**
 * When a parked message is available, which is the last time MySQL has. Claims never return it, since they compare it with
 * a time before that, and read it last in the index they use.
 */
export const PARKED_UNTIL = `'9999-12-31 23:59:59.999999'`

/**
 * The most messages that are stored in one statement. The server keeps a statement prepared for each number of them.
 */
const MAX_ROWS = 20

const LAST_YEAR = 9999

/**
 * The SQL that reads the key of a row as `idHash`, as `hashOf` writes it. Statements that change rows that were read use
 * it rather than hash the id again.
 */
export const SELECT_ID_HASH = 'lower(hex(id_hash)) as idHash'

/**
 * A row to insert
 */
interface OutgoingMessageRow {
  id: string
  values: (string | number | null)[]
  size: number
}

const COLUMNS = `id_hash, id, kind, is_reply, destination, message_name, message, attributes, headers, due_at, available_at`

// A lease runs from now by the database's clock, which claims compare with. Without one, the interval is null.
const ROW = `(unhex(?), ?, ?, ?, ?, ?, ?, ?, ?, ?,
  greatest(cast(? as datetime(6)), coalesce(${NOW} + interval ? microsecond, cast(? as datetime(6)))))`

const toRow = ({
  id,
  kind,
  destination,
  message,
  attributes,
  headers,
  dueAt,
  leaseMs
}: OutgoingMessage): OutgoingMessageRow => {
  const { $name } = message as Message
  if (dueAt.getUTCFullYear() > LAST_YEAR) {
    throw new MessageNotSendable(
      $name,
      MYSQL_PERSISTENCE_NAME,
      `it's due after the year ${LAST_YEAR}, which is the last that MySQL can store`,
      'Send it with a deliverAt or deliverAfter that is sooner'
    )
  }
  for (const [name, text] of Object.entries({
    id,
    'return address': destination
  })) {
    // In what's stored as JSON, it's escaped
    if (text?.isWellFormed() === false) {
      throw new MessageNotSendable(
        $name,
        MYSQL_PERSISTENCE_NAME,
        `its ${name} has half of a surrogate pair, which MySQL can't store`
      )
    }
  }
  const due = toDateTime(dueAt)
  const values = [
    hashOf(id),
    id,
    kind,
    kind === 'reply' ? 1 : 0,
    destination ?? null,
    $name,
    JSON.stringify(message),
    JSON.stringify(attributes),
    JSON.stringify(headers),
    due,
    due,
    leaseMs === undefined ? null : Math.ceil(leaseMs * 1_000),
    due
  ]
  return {
    id,
    values,
    size: values.reduce<number>(
      (size, value) =>
        size + (typeof value === 'string' ? Buffer.byteLength(value) : 8),
      0
    )
  }
}

/**
 * Splits rows so that a statement holds few enough, and is small enough for any server unless it has a single row
 */
const toBatches = (rows: OutgoingMessageRow[]): OutgoingMessageRow[][] => {
  const batches: OutgoingMessageRow[][] = []
  let batchSize = Infinity
  for (const row of rows) {
    const batch = batches.at(-1)
    batchSize += row.size
    if (
      !batch ||
      batch.length === MAX_ROWS ||
      batchSize > ALWAYS_ALLOWED_BYTES
    ) {
      batches.push([row])
      batchSize = row.size
    } else {
      batch.push(row)
    }
  }
  return batches
}

const insertRows = async (
  connection: Queryable,
  table: string,
  rows: OutgoingMessageRow[]
): Promise<void> => {
  await run(
    connection,
    `${INSERT} into ${table} (${COLUMNS}) values ${rows.map(() => ROW).join(', ')}`,
    rows.flatMap(({ values }) => values)
  )
}

/**
 * Stores outgoing messages, leaving any whose id is already stored as it is. A message is first claimable at its due time,
 * or when its lease ends, `leaseMs` after it's stored by the database's clock, if that's later.
 * @returns the ids of the messages that were already stored
 */
export const insertOutgoingMessages = async (
  connection: Queryable,
  table: string,
  outgoingMessages: OutgoingMessage[]
): Promise<string[]> => {
  const rows = outgoingMessages.map(toRow)
  for (const [index, { size }] of rows.entries()) {
    await assertAllowedSize(
      connection,
      size,
      maxAllowedPacket =>
        new MessageNotSendable(
          (outgoingMessages[index].message as Message).$name,
          MYSQL_PERSISTENCE_NAME,
          `it's ${size} bytes, which is over the server's max_allowed_packet of ${maxAllowedPacket}`,
          'Raise max_allowed_packet on the server, which can be up to 1 GB, or keep less in the message, such as the address of a file'
        )
    )
  }
  const duplicateIds: string[] = []
  for (const batch of toBatches(rows)) {
    try {
      await insertRows(connection, table, batch)
    } catch (error) {
      if (!hasErrorNumber(error, ErrorNumber.DuplicateEntry)) {
        throw error
      }
      // It stored none of them, and only undid itself. One at a time shows which are there.
      for (const row of batch) {
        try {
          await insertRows(connection, table, [row])
        } catch (rowError) {
          if (!hasErrorNumber(rowError, ErrorNumber.DuplicateEntry)) {
            throw rowError
          }
          duplicateIds.push(row.id)
        }
      }
    }
  }
  return duplicateIds
}

type ClaimedRow = RowDataPacket & {
  idHash: string
  id: string
  kind: OutgoingMessage['kind']
  destination: string | null
  message: string
  attributes: string
  headers: string
  due_at: string
  attempts: number
}

/**
 * Claims the replies, or the sends and publishes, that are claimable at `now`, or at the database's clock when it isn't
 * given. Each claim adds one to a message's attempts and leases it for `leaseMs` times its attempts, up to `maxLeaseMs`.
 * Call it in a transaction.
 */
export const claimOutgoingMessages = async (
  connection: Queryable,
  table: string,
  { limit, leaseMs, maxLeaseMs, replies, now }: ClaimOutgoingMessagesOptions
): Promise<OutgoingMessage[]> => {
  const time = now ? `cast('${toDateTime(now)}' as datetime(6))` : NOW
  // skip locked lets several processes claim at once without waiting on, or returning, each other's rows. Any plan that
  // sorts would lock every row that's due, so it has to use the index, which has them in order.
  const rows = await run<ClaimedRow[]>(
    connection,
    `select ${SELECT_ID_HASH}, id, kind, destination, message, attributes, headers, ${selectDateTime('due_at')}, attempts
      from ${table} force index (${OUTGOING_MESSAGES_INDEX})
      where is_reply = ${replies ? 1 : 0} and available_at <= ${time}
      order by available_at
      limit ${Math.trunc(limit)}
      for update skip locked`
  )
  if (rows.length === 0) {
    return []
  }
  // MySQL has no "returning". The row is locked, so what was read is still true. The lease comes first, since MySQL sets
  // the columns in this order, each seeing those before.
  await run(
    connection,
    `update ${table}
      set available_at = ${time} + interval cast(least(${Number(leaseMs)} * (attempts + 1), ${Number(maxLeaseMs)}) * 1000 as signed) microsecond,
        attempts = attempts + 1
      where id_hash in ${hashList(rows.map(({ idHash }) => idHash))}`
  )
  return rows
    .map((row): OutgoingMessage => ({
      id: row.id,
      kind: row.kind,
      ...(row.destination === null ? {} : { destination: row.destination }),
      message: JSON.parse(row.message) as object,
      attributes: JSON.parse(row.attributes) as OutgoingMessage['attributes'],
      headers: JSON.parse(row.headers) as OutgoingMessage['headers'],
      dueAt: fromDateTime(row.due_at),
      attempts: row.attempts + 1
    }))
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
}

/**
 * Deletes messages that were sent
 */
export const deleteOutgoingMessages = async (
  connection: Queryable,
  table: string,
  ids: string[]
): Promise<void> => {
  await run<ResultSetHeader>(
    connection,
    `delete from ${table} where id_hash in ${hashList(ids.map(id => hashOf(id)))}`
  )
}

/**
 * Makes claimed messages claimable again. A message was due when it was claimed, so its due time makes it claimable
 * straight away, whatever the clock says.
 */
export const releaseOutgoingMessages = async (
  connection: Queryable,
  table: string,
  claims: OutgoingMessageClaim[]
): Promise<void> => {
  // Matching the attempts leaves a message alone if another process has claimed it since
  const hashed = claims.map(({ id, attempts }) => ({
    hash: hashOf(id),
    attempts
  }))
  await run<ResultSetHeader>(
    connection,
    `update ${table}
      set available_at = due_at, attempts = greatest(attempts - 1, 0)
      where id_hash in ${hashList(hashed.map(({ hash }) => hash))}
        and (id_hash, attempts) in (${hashed
          .map(({ hash, attempts }) => `(x'${hash}', ${Number(attempts)})`)
          .join(', ')})
        and parked_at is null`
  )
}
