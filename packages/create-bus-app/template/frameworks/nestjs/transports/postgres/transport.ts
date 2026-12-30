import type { ConfigService } from '@nestjs/config'
import type { Transport } from '@node-ts/bus-core'
import { PostgresTransport } from '@node-ts/bus-postgres'

/**
 * Sends and receives messages with queues in Postgres tables. Services that use the same database and schema can send
 * each other messages.
 * @see https://node-ts.github.io/bus/transports/postgres
 */
export const createTransport = (config: ConfigService): Transport =>
  new PostgresTransport({
    queueName: 'my-service',
    schemaName: 'bus',
    connection: { connectionString: config.getOrThrow('DATABASE_URL') }
  })
