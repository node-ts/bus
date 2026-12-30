import type { Transport } from '@node-ts/bus-core'
import { PostgresTransport } from '@node-ts/bus-postgres'
import { env } from './env.js'

/**
 * Sends and receives messages with queues in Postgres tables. Services that use the same database and schema can send
 * each other messages.
 * @see https://node-ts.github.io/bus/transports/postgres
 */
export const createTransport = (): Transport =>
  new PostgresTransport({
    queueName: 'my-service',
    schemaName: 'bus',
    connection: { connectionString: env('DATABASE_URL') }
  })
