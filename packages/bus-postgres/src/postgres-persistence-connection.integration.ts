import { Logger } from '@node-ts/bus-core'
import {
  persistenceConnectionTests,
  runUntilKilled,
  ServerAddress,
  UnreliableServer
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { PostgresPersistence } from './postgres-persistence'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'
const { hostname, port } = new URL(connectionString)

const schemaName = 'persistence_connection_tests'

jest.setTimeout(30_000)

const user = `health-${randomUUID()}`
const databaseAddress = { host: hostname, port: Number(port || 5432) }

/**
 * Connects through a server, as a user with a name and password that must not be shown
 */
const connectionThrough = ({ host, port: serverPort }: ServerAddress) => {
  const url = new URL(connectionString)
  url.hostname = host
  url.port = String(serverPort)
  url.username = user
  url.password = user
  return { connectionString: url.toString() }
}

describe('PostgresPersistence', () => {
  describe('when its health is asked for', () => {
    const postgres = new Pool({ connectionString })

    beforeAll(async () => {
      await postgres.query(
        `create role "${user}" login superuser password '${user}'`
      )
    })

    afterAll(async () => {
      await postgres.query(`drop schema if exists "${schemaName}" cascade`)
      await postgres.query(`reassign owned by "${user}" to current_user`)
      await postgres.query(`drop owned by "${user}"`)
      await postgres.query(`drop role "${user}"`)
      await postgres.end()
    })

    persistenceConnectionTests(
      databaseAddress,
      server =>
        new PostgresPersistence({
          schemaName,
          connection: connectionThrough(server)
        }),
      [user, schemaName]
    )

    it('should go by its own queries on a bus that sends no stored messages', async () => {
      const server = new UnreliableServer(databaseAddress)
      const address = await server.listen()
      const sut = new PostgresPersistence({
        schemaName,
        connection: connectionThrough(address)
      })
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      const begin = async () => {
        const transaction = await sut.beginTransaction()
        await transaction.rollback()
      }
      expect(sut.connectionHealth()).toEqual({ status: 'unknown' })
      await begin()
      expect(sut.connectionHealth().status).toEqual('up')

      server.mode = 'down'
      server.drop()
      const statuses = new Set<string>()
      while (sut.connectionHealth().status !== 'down') {
        await begin().catch(() => undefined)
        statuses.add(sut.connectionHealth().status)
        await setTimeout(100)
      }
      expect([...statuses]).toEqual(['unknown', 'down'])
      const { since, reason } = sut.connectionHealth()
      expect(reason).toEqual('Postgres could not be reached')
      expect(Date.now() - +since!).toBeGreaterThanOrEqual(5_000)
      const shown = JSON.stringify(sut.connectionHealth())
      expect(shown).not.toContain(user)
      expect(shown).not.toContain(address.host)

      server.mode = 'up'
      await begin()
      expect(sut.connectionHealth().status).toEqual('up')
      await sut.dispose()
      await server.close()
    })

    it('should be up when Postgres refuses a statement', async () => {
      const sut = new PostgresPersistence({
        schemaName: 'health_missing_schema',
        connection: { connectionString }
      })
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      await expect(
        sut.claimDueOutgoingMessages({
          limit: 1,
          leaseMs: 1,
          maxLeaseMs: 1,
          replies: false
        })
      ).rejects.toMatchObject({ code: '42P01' })
      expect(sut.connectionHealth().status).toEqual('up')
      await sut.dispose()
    })
  })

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
