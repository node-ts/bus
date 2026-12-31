import { EventEmitter } from 'node:events'
import { Pool, PoolConfig, QueryResult } from 'pg'

/**
 * A statement that a pool was given
 */
export interface FakeStatement {
  text: string
  values: unknown[] | undefined
}

/**
 * Creates a pool whose clients answer statements with a function, rather than connect to Postgres
 * @param answer returns or throws what a statement does. The default returns no rows.
 * @returns the pool, and the statements that it was given
 */
export const createFakePool = (
  answer: (statement: FakeStatement) => Partial<QueryResult> = () => ({})
): { pool: Pool; statements: FakeStatement[] } => {
  const statements: FakeStatement[] = []

  class FakeClient extends EventEmitter {
    // The pool only keeps clients that are
    readonly _queryable = true

    connect(callback: () => void): void {
      process.nextTick(callback)
    }

    query(
      query: string | FakeStatement,
      values?: unknown[],
      callback?: (error: unknown, result?: unknown) => void
    ): Promise<unknown> | undefined {
      const statement =
        typeof query === 'string'
          ? { text: query, values }
          : { text: query.text, values: query.values ?? values }
      statements.push(statement)
      const result = new Promise(resolve =>
        resolve({ rowCount: 0, rows: [], ...answer(statement) })
      )
      if (!callback) {
        return result
      }
      void result.then(
        value => callback(undefined, value),
        (error: unknown) => callback(error)
      )
      return undefined
    }

    end(callback?: () => void): void {
      callback?.()
    }
  }

  return {
    pool: new Pool({
      Client: FakeClient,
      // Without timers that outlive a test
      idleTimeoutMillis: 0
    } as unknown as PoolConfig),
    statements
  }
}
