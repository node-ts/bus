import { Pool, PoolClient } from 'pg'

/**
 * A transaction of an application's own, without the bus: commits what the work did, or rolls it back if it throws
 */
export const inTransaction = async <TResult>(
  pool: Pool,
  work: (client: PoolClient) => Promise<TResult>
): Promise<TResult> => {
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
