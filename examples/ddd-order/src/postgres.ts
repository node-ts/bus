import { Pool, type PoolClient } from 'pg'

export const connection = {
  connectionString: 'postgres://postgres:postgres@localhost:5433/postgres'
}

export const pool = new Pool(connection)
// A connection that's lost while nobody uses it. The pool opens another, but without a listener the process would end.
pool.on('error', error => console.error(`Lost a connection: ${error.message}`))

/** Commits what the work did, or rolls it back if it throws */
export const inTransaction = async <T>(
  work: (client: PoolClient) => Promise<T>
): Promise<T> => {
  const client = await pool.connect()
  // Its queries report a lost connection too. Without a listener, this event would end the process.
  const ignore = () => undefined
  client.on('error', ignore)
  let isBroken = false
  try {
    await client.query('begin')
    const result = await work(client)
    // Once a query has failed, even if that was caught, Postgres answers this with a rollback, and not with an error
    const { command } = await client.query('commit')
    if (command !== 'COMMIT') {
      throw new Error('Rolled back, because one of its queries failed')
    }
    return result
  } catch (error) {
    // If this fails too, the first error is still the one to throw
    await client.query('rollback').catch(() => {
      isBroken = true
    })
    throw error
  } finally {
    client.off('error', ignore)
    // Closes a connection that may still have the transaction open, rather than lend it out again
    client.release(isBroken)
  }
}
