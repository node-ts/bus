import { MysqlPersistence } from '@node-ts/bus-mysql'
import { createPool } from 'mysql2/promise'

const connection = {
  uri: process.env.MYSQL_URL,
  // mysql2 turns keepalive on by default, but only checks after two hours on most systems
  keepAliveInitialDelay: 10_000,
  connectionLimit: 30
}
const pool = createPool(connection)

export const persistence = new MysqlPersistence(
  { connection, databaseName: 'workflows' },
  pool
)
