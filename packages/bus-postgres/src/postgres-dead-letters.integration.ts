import { Bus, BusInstance, handlerFor } from '@node-ts/bus-core'
import {
  DeadLetterTestEvent,
  deadLetterTests,
  silentLogger
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Pool } from 'pg'
import { PostgresTransport } from './postgres-transport'
import { PostgresTransportMessage } from './postgres-transport-message'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const schemaName = 'transport_dead_letter_tests'

describe('PostgresTransport dead letters', () => {
  const postgres = new Pool({ connectionString })

  beforeAll(async () =>
    postgres.query(`drop schema if exists "${schemaName}" cascade;`)
  )

  afterAll(async () => postgres.end())

  deadLetterTests(
    queueName =>
      new PostgresTransport({
        queueName,
        schemaName,
        connection: { connectionString }
      }),
    {
      isShared: false,
      deleteQueue: async queueName => {
        await postgres.query(
          `delete from "${schemaName}".transport_queues where name = $1;`,
          [queueName]
        )
      },
      readHeaders: ({ raw }) => (raw as PostgresTransportMessage).headers,
      interruptedReplay: {
        script: join(__dirname, 'test/interrupted-replay.mts'),
        env: { SCHEMA_NAME: schemaName, CONNECTION_STRING: connectionString }
      }
    }
  )

  describe('when the role is only allowed what a service needs', () => {
    const role = `bus_dead_letters_${randomUUID().replaceAll('-', '')}`
    let sut: BusInstance

    beforeAll(async () => {
      await postgres.query(`
        create role ${role} login password 'password';
        grant usage on schema "${schemaName}" to ${role};
        grant insert on "${schemaName}".transport_dead_letters to ${role};
      `)
      const url = new URL(connectionString)
      url.username = role
      url.password = 'password'
      sut = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(
          new PostgresTransport({
            queueName: 'bus-test-restricted',
            schemaName,
            connection: { connectionString: url.toString() }
          })
        )
        .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
        .build()
    })

    afterAll(async () => {
      await sut.dispose()
      await postgres.query(`drop owned by ${role}; drop role ${role};`)
    })

    it('should name the right that is missing', async () => {
      await expect(sut.listDeadLetters()).rejects.toMatchObject({
        message: expect.stringContaining("isn't allowed to list"),
        help: expect.stringContaining(
          `GRANT SELECT, DELETE ON "${schemaName}"."transport_dead_letters"`
        )
      })
    })
  })

  describe('when the tables were never provisioned', () => {
    it('should say so', async () => {
      const sut = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(
          new PostgresTransport({
            queueName: 'bus-test-missing',
            schemaName: 'transport_dead_letter_missing',
            connection: { connectionString }
          })
        )
        .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
        .build()
      await expect(sut.listDeadLetters()).rejects.toThrow(
        'transport_dead_letters'
      )
      await sut.dispose()
    })
  })
})
