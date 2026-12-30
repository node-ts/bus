import { ConnectionHealth, Milliseconds } from '@node-ts/bus-core'
import { isStatementError } from './postgres-sql'

/**
 * How far apart two failures have to be, with no answer between them, so that a connection that was dropped isn't an outage
 */
const DOWN_AFTER_MS: Milliseconds = 5_000

/**
 * How long a failure says anything. A bus that has nothing to handle makes no queries, so nothing would end it.
 */
const FORGET_AFTER_MS: Milliseconds = 30_000

/**
 * Tells from the queries a bus makes anyway whether Postgres can be reached, for `connectionHealth()`. A query that takes
 * long says nothing, since it can wait for a lock or for a free connection in the pool.
 */
export class QueryOutcomes {
  private answeredAt: Date | undefined
  private failure:
    { since: number; lastAt: number; code: string | undefined } | undefined

  /**
   * Runs a query, and settles as it does
   */
  async track<T>(query: () => Promise<T>): Promise<T> {
    try {
      const result = await query()
      this.answered()
      return result
    } catch (error) {
      if (isStatementError(error)) {
        this.answered()
      } else {
        this.failed(error)
      }
      throw error
    }
  }

  get health(): ConnectionHealth {
    const { answeredAt, failure } = this
    if (!failure) {
      return answeredAt ? { status: 'up', answeredAt } : { status: 'unknown' }
    }
    const { since, lastAt, code } = failure
    return lastAt - since >= DOWN_AFTER_MS &&
      Date.now() - lastAt < FORGET_AFTER_MS
      ? {
          status: 'down',
          since: new Date(since),
          answeredAt,
          reason: 'Postgres could not be reached',
          code
        }
      : { status: 'unknown', answeredAt }
  }

  private answered(): void {
    this.answeredAt = new Date()
    this.failure = undefined
  }

  private failed(error: unknown): void {
    const { code } = (error ?? {}) as { code?: unknown }
    const now = Date.now()
    const isSameOutage =
      this.failure && now - this.failure.lastAt < FORGET_AFTER_MS
    this.failure = {
      since: isSameOutage ? this.failure!.since : now,
      lastAt: now,
      code: typeof code === 'string' ? code : undefined
    }
  }
}
