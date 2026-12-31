import { Pool, type PoolClient } from 'pg'

export const connection = {
  connectionString: 'postgres://postgres:postgres@localhost:5433/postgres'
}

export const pool = new Pool(connection)

/** Commits what the work did, or rolls it back if it throws */
export const inTransaction = async <T>(
  work: (client: PoolClient) => Promise<T>
): Promise<T> => {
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
