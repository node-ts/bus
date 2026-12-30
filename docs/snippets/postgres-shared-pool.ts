import { PostgresPersistence } from '@node-ts/bus-postgres'
import { Pool } from 'pg'

const connection = {
  connectionString: 'postgres://postgres:password@localhost:5432/postgres',
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000
}
const pool = new Pool(connection)
pool.on('error', error => console.warn(error.message))

export const persistence = new PostgresPersistence(
  { connection, schemaName: 'workflows' },
  pool
)
