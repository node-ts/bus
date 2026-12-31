import {
  Bus,
  Logger,
  OutgoingMessage,
  PersistenceTransaction,
  sleep
} from '@node-ts/bus-core'
import {
  CrashTestCommand,
  persistenceConnectionTests,
  runUntilKilled,
  ServerAddress,
  UnreliableServer
} from '@node-ts/bus-test'
import { createPool, Pool, RowDataPacket } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Mock } from 'typemoq'
import { MysqlPersistence } from './mysql-persistence'
import { createTestPool, mysqlUrl } from './test/mysql-url'

const { hostname, port } = new URL(mysqlUrl)

const databaseName = 'bus_connection_tests'

jest.setTimeout(30_000)

// A user name has at most 32 characters
const user = `health-${randomUUID().slice(0, 8)}`
const databaseAddress = { host: hostname, port: Number(port || 3306) }

/**
 * Connects through a server, as a user with a name and password that must not be shown
 */
const connectionThrough = ({ host, port: serverPort }: ServerAddress) => {
  const url = new URL(mysqlUrl)
  url.hostname = host
  url.port = String(serverPort)
  url.username = user
  url.password = user
  return { uri: url.href }
}

const createMessage = (): OutgoingMessage => {
  const id = randomUUID()
  return {
    id,
    kind: 'send',
    message: { $name: CrashTestCommand.NAME, $version: 0 },
    attributes: { messageId: id, attributes: {}, stickyAttributes: {} },
    headers: {},
    dueAt: new Date()
  }
}

describe('MysqlPersistence', () => {
  describe('when its health is asked for', () => {
    const mysql = createTestPool()

    beforeAll(async () => {
      await mysql.query(`create user \`${user}\` identified by '${user}'`)
      await mysql.query(`grant all on *.* to \`${user}\``)
    })

    afterAll(async () => {
      await mysql.query(`drop database if exists ${databaseName}`)
      await mysql.query(`drop user \`${user}\``)
      await mysql.end()
    })

    persistenceConnectionTests(
      databaseAddress,
      server =>
        new MysqlPersistence({
          databaseName,
          connection: connectionThrough(server)
        }),
      [user, databaseName]
    )

    it('should not know on a bus that sends no stored messages, which stays healthy and ready', async () => {
      const server = new UnreliableServer(databaseAddress)
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withPersistence(
          new MysqlPersistence({
            databaseName,
            connection: connectionThrough(await server.listen())
          })
        )
        .withAutoProvision()
        .asSendOnly()
        .build()
      const sendLater = async () =>
        sut.send(CrashTestCommand({ value: 'later' }), {
          deliverAfter: 60_000
        })
      const expected = {
        ready: true,
        status: 'healthy',
        persistence: { status: 'unknown' }
      }
      await sut.initialize()
      await sendLater()
      expect(sut.health()).toMatchObject(expected)

      server.mode = 'down'
      server.drop()
      await expect(sendLater()).rejects.toThrow()
      expect(sut.health()).toMatchObject(expected)
      await sut.dispose()
      await server.close()
    })
  })

  describe('when the server becomes read-only while it is connected', () => {
    // Root can still write to a read-only server
    const appUser = `app-${randomUUID().slice(0, 8)}`
    const readOnlyDatabase = 'bus_read_only_tests'
    const mysql = createTestPool()
    let sut: MysqlPersistence
    let errors: unknown[]
    let connectionsLeft: number[]

    const countConnections = async () => {
      // The server may still be closing one
      await sleep(200)
      const [rows] = await mysql.query<RowDataPacket[]>(
        'select 1 from information_schema.processlist where user = ?',
        [appUser]
      )
      return rows.length
    }

    beforeAll(async () => {
      const setup = createSutFor(mysqlUrl)
      await setup.provision({ workflows: [], dryRun: false })
      await setup.dispose()
      await mysql.query(`create user \`${appUser}\` identified by 'app'`)
      await mysql.query(
        `grant select, insert, update, delete on ${readOnlyDatabase}.* to \`${appUser}\``
      )
      const url = new URL(mysqlUrl)
      url.username = appUser
      url.password = 'app'
      sut = createSutFor(url.href)
      const store = async (
        target: Pick<PersistenceTransaction, 'storeOutgoingMessages'>
      ) =>
        target.storeOutgoingMessages([createMessage()]).catch((e: unknown) => e)

      errors = []
      connectionsLeft = []
      await store(sut)
      const transaction = await sut.beginTransaction()
      await mysql.query('set global read_only = 1')
      errors.push(await store(transaction))
      await transaction.rollback()
      connectionsLeft.push(await countConnections())
      errors.push(await store(sut))
      connectionsLeft.push(await countConnections())
    })

    afterAll(async () => {
      await mysql.query('set global read_only = 0')
      await sut.dispose()
      await mysql.query(`drop database if exists ${readOnlyDatabase}`)
      await mysql.query(`drop user \`${appUser}\``)
      await mysql.end()
    })

    const createSutFor = (uri: string) => {
      const persistence = new MysqlPersistence({
        databaseName: readOnlyDatabase,
        connection: { uri }
      })
      persistence.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      })
      return persistence
    }

    it('should fail what writes', () => {
      expect(errors).toEqual([
        expect.objectContaining({ errno: 1290 }),
        expect.objectContaining({ errno: 1290 })
      ])
    })

    it('should close the connections, so the next goes to the new primary', () => {
      expect(connectionsLeft).toEqual([0, 0])
    })
  })

  describe('when MySQL stops answering', () => {
    let server: UnreliableServer
    let connection: { uri: string }

    beforeEach(async () => {
      server = new UnreliableServer({
        host: hostname,
        port: Number(port || 3306)
      })
      const address = await server.listen()
      const url = new URL(mysqlUrl)
      url.hostname = address.host
      url.port = String(address.port)
      connection = { uri: url.href }
    })

    afterEach(async () => server.close())

    const createSut = async (pool?: Pool) => {
      const sut = new MysqlPersistence({ databaseName, connection }, pool)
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
          DATABASE_NAME: databaseName,
          MYSQL_TEST_URL: connection.uri
        },
        child => {
          server.mode = 'frozen'
          child.send('frozen')
        }
      )
      expect(exit).toEqual(0)
    })

    it('should stop waiting for a pool that was passed in', async () => {
      const pool = createPool(connection.uri)
      const sut = await createSut(pool)
      const waiting = expect(sut.beginTransaction()).rejects.toThrow()
      await querySent()
      await sut.dispose({ signal: AbortSignal.abort() })
      await server.close()
      await waiting
    })
  })
})
