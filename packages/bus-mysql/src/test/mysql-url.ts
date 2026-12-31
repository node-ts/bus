import { createPool, Pool, RowDataPacket } from 'mysql2/promise'

/**
 * The server the tests run on: that of docker-compose.yml, or the one in `MYSQL_URL`
 */
export const mysqlUrl =
  process.env.MYSQL_URL ||
  'mysql://root:password@localhost:3316?allowPublicKeyRetrieval=true'

/**
 * Creates a pool for a test's own statements
 */
export const createTestPool = (): Pool => createPool(mysqlUrl)

/**
 * Reads rows for a test
 */
export const queryRows = async <TRow>(
  pool: Pool,
  sql: string,
  values: unknown[] = []
): Promise<TRow[]> => {
  const [rows] = await pool.query<RowDataPacket[]>(sql, values)
  return rows as TRow[]
}
