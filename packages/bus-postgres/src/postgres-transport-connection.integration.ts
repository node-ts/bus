import { transportConnectionTests } from '@node-ts/bus-test'
import { Pool } from 'pg'
import { PostgresTransport } from './postgres-transport'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'
const { hostname, port } = new URL(connectionString)

const schemaName = 'transport_connection_tests'

describe('PostgresTransport', () => {
  afterAll(async () => {
    const postgres = new Pool({ connectionString })
    await postgres.query(`drop schema if exists "${schemaName}" cascade;`)
    await postgres.end()
  })

  transportConnectionTests(
    { host: hostname, port: Number(port || 5432) },
    server => {
      const url = new URL(connectionString)
      url.hostname = server.host
      url.port = String(server.port)
      return new PostgresTransport({
        queueName: '@node-ts/bus-postgres-connection-test',
        schemaName,
        visibilityTimeoutMs: 3_000,
        connection: { connectionString: url.toString() }
      })
    }
  )
})
