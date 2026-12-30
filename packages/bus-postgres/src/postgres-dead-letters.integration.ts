import {
  Bus,
  BusInstance,
  handlerFor,
  TransportDeadLetter
} from '@node-ts/bus-core'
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

  describe('when there are more than it reads at once', () => {
    const queueName = 'bus-test-pages'
    const COUNT = 1_001
    const transport = new PostgresTransport({
      queueName,
      schemaName,
      connection: { connectionString }
    })
    let sut: BusInstance

    const add = async (queue: string, from: number, to: number) =>
      postgres.query(
        `insert into "${schemaName}".transport_dead_letters (queue, body, attributes, headers, failed_at)
         select $1, $2, jsonb_build_object('messageId', 'm-' || i), '{}', now() from generate_series($3::int, $4::int) i;`,
        [
          queue,
          JSON.stringify(DeadLetterTestEvent({ value: 'page' })),
          from,
          to
        ]
      )

    beforeAll(async () => {
      sut = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
        .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
        .withAutoProvision()
        .build()
      await sut.initialize()
      await add(queueName, 1, COUNT)
      await add('bus-test-another', 1, 1)
    })

    afterAll(async () => sut.dispose())

    it('should list each one once', async () => {
      const { deadLetters, more } = await sut.listDeadLetters({ limit: 2_000 })
      expect(
        new Set(deadLetters.map(({ messageId }) => messageId)).size
      ).toEqual(COUNT)
      expect(deadLetters).toHaveLength(COUNT)
      expect(more).toEqual(false)
    })

    it("should not replay or remove another queue's", async () => {
      const {
        rows: [{ id }]
      } = await postgres.query(
        `select id from "${schemaName}".transport_dead_letters where queue = 'bus-test-another';`
      )
      const { deadLetters } = transport
      const another = { id } as TransportDeadLetter
      expect(await deadLetters.replay(another)).toEqual(false)
      expect(await deadLetters.remove(another)).toEqual(false)
    })
  })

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

    it('should say that nothing was changed when it may list but not replay', async () => {
      const table = `"${schemaName}".transport_dead_letters`
      await postgres.query(`
        grant select on ${table} to ${role};
        insert into ${table} (queue, body, attributes, headers, failed_at)
        values ('bus-test-restricted', '{}', '{}', '{}', now());
      `)
      const {
        deadLetters: [{ id }]
      } = await sut.listDeadLetters()
      // Not DeadLettersIncomplete, which would say that it may be in both places
      await expect(sut.replayDeadLetters({ ids: [id] })).rejects.toMatchObject({
        message: expect.stringContaining("isn't allowed to list or change"),
        isDeadLetterUnchanged: true
      })
      expect((await sut.listDeadLetters()).deadLetters).toHaveLength(1)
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
