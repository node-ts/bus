import { Bus, handlerFor, Logger, MessageSerializer } from '@node-ts/bus-core'
import {
  CrashTestCommand,
  ServerAddress,
  transportConnectionTests,
  UnreliableServer
} from '@node-ts/bus-test'
import { setTimeout } from 'node:timers/promises'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { PostgresTransport } from './postgres-transport'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'
const { hostname, port } = new URL(connectionString)

const schemaName = 'transport_connection_tests'
const missingSchemaName = 'transport_health_tests'

describe('PostgresTransport', () => {
  afterAll(async () => {
    const postgres = new Pool({ connectionString })
    for (const name of [schemaName, missingSchemaName]) {
      await postgres.query(`drop schema if exists "${name}" cascade;`)
    }
    await postgres.end()
  })

  const broker = { host: hostname, port: Number(port || 5432) }

  const createTransport = (server: ServerAddress) => {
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

  describe('when it has not connected', () => {
    // The shared tests leave out a transport that has no connectionHealth()
    it('should not know its health', () => {
      expect(createTransport(broker).connectionHealth()).toEqual({
        status: 'unknown'
      })
    })
  })

  transportConnectionTests(broker, createTransport, {
    countsAbandonedDeliveries: true,
    noticesFrozenBroker: true,
    confidential: [schemaName, new URL(connectionString).password]
  })

  describe('when its tables do not exist', () => {
    it('should not be ready until they do', async () => {
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(
          new PostgresTransport({
            queueName: 'health',
            schemaName: missingSchemaName,
            connection: { connectionString }
          })
        )
        .withResourceVerification(false)
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await sut.initialize()
      await sut.start()
      while (!sut.health().transport.code) {
        await setTimeout(50)
      }
      expect(sut.health()).toMatchObject({
        live: true,
        ready: false,
        transport: { status: 'down', code: '42P01' }
      })
      expect(JSON.stringify(sut.health())).not.toContain(missingSchemaName)
      await sut.provision()
      while (!sut.health().ready) {
        await setTimeout(50)
      }
      await sut.dispose()
    })
  })

  describe('when a message is settled as it closes out of time, with no idle connection', () => {
    const server = new UnreliableServer(broker)

    afterAll(async () => server.close())

    it('should not leave the connection it makes open', async () => {
      const sut = createTransport(await server.listen())
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: Mock.ofType<MessageSerializer>().object
      })
      server.mode = 'frozen'
      const closing = sut.dispose({ signal: AbortSignal.abort() })
      await expect(
        sut.returnMessage(
          { raw: {} } as Parameters<typeof sut.returnMessage>[0],
          0
        )
      ).rejects.toThrow('Connection terminated')
      await closing
      // For longer than it takes to connect
      await setTimeout(100)
      await server.allClosed()
    })
  })
})
