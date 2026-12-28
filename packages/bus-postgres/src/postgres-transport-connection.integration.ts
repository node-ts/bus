import { Logger, MessageSerializer } from '@node-ts/bus-core'
import {
  ServerAddress,
  transportConnectionTests,
  UnreliableServer
} from '@node-ts/bus-test'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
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

  transportConnectionTests(broker, createTransport, {
    countsAbandonedDeliveries: true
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
      await new Promise(resolve => setTimeout(resolve, 100))
      await server.allClosed()
    })
  })
})
