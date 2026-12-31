import { PostgresPersistence, PostgresTransport } from '@node-ts/bus-postgres'

const connection = {
  connectionString: 'postgres://postgres:postgres@localhost:5433/postgres'
}

/** Runs each message in a transaction, and keeps what it publishes in that */
export const createPersistence = () =>
  new PostgresPersistence({ connection, schemaName: 'bus' })

/** Queues the messages in Postgres too, so there's no broker to run */
export const createTransport = () =>
  new PostgresTransport({ connection, schemaName: 'bus', queueName: 'orders' })
