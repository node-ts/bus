import { FAILURE_HEADER, fromFailureHeader } from '@node-ts/bus-core'
import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { transportCrashTests } from '@node-ts/bus-test'
import { join } from 'node:path'
import { Pool } from 'pg'
import { PostgresTransport } from './postgres-transport'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const schemaName = 'transport_crash_tests'

describe('PostgresTransport', () => {
  const postgres = new Pool({ connectionString })

  beforeAll(async () =>
    postgres.query(`drop schema if exists "${schemaName}" cascade;`)
  )

  afterAll(async () => postgres.end())

  transportCrashTests(
    queueName =>
      new PostgresTransport({
        queueName,
        schemaName,
        connection: { connectionString },
        visibilityTimeoutMs: 3_000
      }),
    join(__dirname, 'test/crashing-service.mts'),
    { SCHEMA_NAME: schemaName, CONNECTION_STRING: connectionString },
    async queueName => {
      while (true) {
        const { rows } = await postgres.query(
          `delete from "${schemaName}".transport_dead_letters where queue = $1 returning body, attributes, headers;`,
          [queueName]
        )
        if (rows.length) {
          return (
            rows as {
              body: string
              attributes: MessageAttributes
              headers: Record<string, unknown>
            }[]
          ).map(({ body, attributes, headers }) => ({
            message: JSON.parse(body) as Message,
            attributes,
            headers,
            failure: fromFailureHeader(headers[FAILURE_HEADER])
          }))
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
  )
})
