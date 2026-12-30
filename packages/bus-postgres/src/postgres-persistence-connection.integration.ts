import { Logger } from '@node-ts/bus-core'
import { runUntilKilled, UnreliableServer } from '@node-ts/bus-test'
import { join } from 'node:path'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { PostgresPersistence } from './postgres-persistence'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'
const { hostname, port } = new URL(connectionString)

const schemaName = 'persistence_connection_tests'

jest.setTimeout(30_000)

describe('PostgresPersistence', () => {
  describe('when Postgres stops answering', () => {
    let server: UnreliableServer
    let connection: { connectionString: string }

    beforeEach(async () => {
      server = new UnreliableServer({
        host: hostname,
        port: Number(port || 5432)
      })
      const address = await server.listen()
      const url = new URL(connectionString)
      url.hostname = address.host
      url.port = String(address.port)
      connection = { connectionString: url.toString() }
    })

    afterEach(async () => server.close())

    const createSut = async (pool?: Pool) => {
      const sut = new PostgresPersistence({ schemaName, connection }, pool)
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      // Leaves an idle connection
      const transaction = await sut.beginTransaction()
      await transaction.rollback()
      server.mode = 'frozen'
      return sut
    }

    /**
     * The pool gives out a connection on the next tick, and never does if it's ended before that
     */
    const querySent = async () => new Promise(resolve => setImmediate(resolve))

    it('should close its idle connections when it is disposed', async () => {
      const sut = await createSut()
      await sut.dispose({ signal: new AbortController().signal })
      await server.allClosed()
    })

    it('should reject what waits for an answer once the time to close is up', async () => {
      const sut = await createSut()
      const waiting = expect(sut.beginTransaction()).rejects.toBeInstanceOf(
        Error
      )
      await querySent()
      const outOfTime = new AbortController()
      const disposing = sut.dispose({ signal: outOfTime.signal })
      outOfTime.abort()
      await Promise.all([disposing, waiting])
      await server.allClosed()
    })

    it('should end the process of a bus that is disposed while a handler waits for its transaction', async () => {
      const exit = await runUntilKilled(
        join(__dirname, 'test/frozen-service.mts'),
        {
          SCHEMA_NAME: schemaName,
          CONNECTION_STRING: connection.connectionString
        },
        child => {
          server.mode = 'frozen'
          child.send('frozen')
        }
      )
      expect(exit).toEqual(0)
    })

    it('should stop waiting for a pool that was passed in', async () => {
      const pool = new Pool(connection)
      pool.on('error', () => undefined)
      const sut = await createSut(pool)
      const waiting = expect(sut.beginTransaction()).rejects.toThrow()
      await querySent()
      await sut.dispose({ signal: AbortSignal.abort() })
      await server.close()
      await waiting
    })
  })
})
