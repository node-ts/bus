import {
  EndpointNotFound,
  FAILURE_HEADER,
  ResourcesNotProvisioned,
  TransportDeadLetter,
  TransportDeadLetters,
  TransportReadDeadLettersOptions
} from '@node-ts/bus-core'
import { escapeLiteral, QueryResult } from 'pg'
import { explainError } from './explain-error'
import { PostgresConnections } from './postgres-connections'
import {
  connectWith,
  hasErrorCode,
  isStatementError,
  isUndefinedTableError,
  queryStoredData
} from './postgres-sql'

const TRANSPORT_NAME = 'PostgresTransport'

/**
 * How many dead letters are read at once, so that their bodies are never all in memory
 */
const PAGE_SIZE = 500

/**
 * Postgres' insufficient_privilege error code
 */
const PERMISSION_DENIED = '42501'

/**
 * The transport's tables, quoted and with their schema
 */
export interface PostgresDeadLetterTables {
  messages: string
  queues: string
  deadLetters: string
}

/**
 * Reads, replays and removes the dead letters of one queue. Reading holds and changes nothing, and each change is one
 * statement, so it's done or it isn't.
 */
export class PostgresDeadLetters implements TransportDeadLetters {
  /**
   * @param postgres the transport's pool
   * @param queueName the queue whose dead letters it's for
   * @param tables the transport's tables
   * @param notifySql writes the query that notifies the queue of each row of a CTE, and returns a row for each queue
   */
  constructor(
    private readonly postgres: PostgresConnections,
    private readonly queueName: string,
    private readonly tables: PostgresDeadLetterTables,
    private readonly notifySql: (cte: string) => string
  ) {}

  async *read({
    ids
  }: TransportReadDeadLettersOptions): AsyncGenerator<TransportDeadLetter> {
    // The ids come first, since sorting the queue again for each page takes minutes with 500,000
    const { rows } = await this.query(
      `
      select id from ${this.tables.deadLetters}
      where queue = $1 and ($2::text[] is null or id::text = any($2) or attributes->>'messageId' = any($2))
      order by failed_at, id;`,
      [this.queueName, ids]
    )
    const found = (rows as { id: string }[]).map(({ id }) => id)
    for (let from = 0; from < found.length; from += PAGE_SIZE) {
      const page = await this.query(
        `
        select id, body, attributes->>'messageId' as message_id, headers->>${escapeLiteral(FAILURE_HEADER)} as failure
        from ${this.tables.deadLetters}
        where id = any($1::uuid[])
        order by failed_at, id;`,
        [found.slice(from, from + PAGE_SIZE)]
      )
      for (const row of page.rows as {
        id: string
        body: string
        message_id: string | null
        failure: string | null
      }[]) {
        yield {
          id: row.id,
          movedFrom: this.queueName,
          failureHeader: row.failure,
          messageId: row.message_id ?? undefined,
          body: row.body,
          raw: undefined
        }
      }
    }
  }

  async replay({ id }: TransportDeadLetter): Promise<boolean> {
    const { rowCount } = await this.query(
      `
      with replayed as (
        delete from ${this.tables.deadLetters}
        where id = $1 and queue = $2 and exists (select from ${this.tables.queues} where name = $2)
        returning queue, body, attributes, headers
      ), inserted as (
        insert into ${this.tables.messages} (queue, body, attributes, headers, visible_at)
        select queue, body, attributes, headers - ${escapeLiteral(FAILURE_HEADER)}, now()
        from replayed
        returning queue
      )
      ${this.notifySql('inserted')}`,
      [id, this.queueName]
    )
    if (rowCount) {
      return true
    }
    const queue = await this.query(
      `select from ${this.tables.queues} where name = $1;`,
      [this.queueName]
    )
    if (!queue.rowCount) {
      throw new EndpointNotFound(TRANSPORT_NAME)
    }
    return false
  }

  async remove({ id }: TransportDeadLetter): Promise<boolean> {
    const { rowCount } = await this.query(
      `delete from ${this.tables.deadLetters} where id = $1 and queue = $2;`,
      [id, this.queueName]
    )
    return !!rowCount
  }

  /**
   * @throws ResourcesNotProvisioned if the transport's tables don't exist
   */
  private async query(sql: string, values: unknown[]): Promise<QueryResult> {
    try {
      return await connectWith(TRANSPORT_NAME, this.postgres.pool, async () =>
        queryStoredData(this.postgres, sql, values)
      )
    } catch (error) {
      if (isUndefinedTableError(error)) {
        throw new ResourcesNotProvisioned(TRANSPORT_NAME, [
          `Postgres table ${this.tables.deadLetters}`
        ])
      }
      if (hasErrorCode(error, PERMISSION_DENIED)) {
        explainError(error, () => ({
          summary: `${TRANSPORT_NAME} isn't allowed to list or change dead letters`,
          help: `A service doesn't need this, so its role may not have it. Use a role that also has: GRANT SELECT, DELETE ON ${this.tables.deadLetters}. To replay, it also needs what \`bus provision --permissions\` lists for the service.`
        }))
      }
      if (isStatementError(error)) {
        // Postgres answered, so it rolled the statement back
        Object.assign(error as Error, { isDeadLetterUnchanged: true })
      }
      throw error
    }
  }
}
