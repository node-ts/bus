import { Pool, PoolClient } from 'pg'

/**
 * A transaction of an application's own, without the bus: commits what the work did, or rolls it back if it throws
 */
export const inTransaction = async <TResult>(
  pool: Pool,
  work: (client: PoolClient) => Promise<TResult>
): Promise<TResult> => {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await work(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}
