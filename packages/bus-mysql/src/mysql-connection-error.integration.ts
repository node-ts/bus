import { Bus, Logger } from '@node-ts/bus-core'
import { createPool, Pool, PoolOptions } from 'mysql2/promise'
import { connect, Socket } from 'node:net'
import { inspect } from 'node:util'
import { Mock } from 'typemoq'
import { MysqlPersistence } from './mysql-persistence'
import { createTestPool, mysqlUrl } from './test/mysql-url'
import { recordLogs } from './test/record-logs'

const databaseName = 'bus_connection_error_tests'
const password = 'not-the-password'
const { hostname, port } = new URL(mysqlUrl)

/**
 * The URL of the test server with something of it changed
 */
const urlWith = (change: (url: URL) => void): string => {
  const url = new URL(mysqlUrl)
  change(url)
  return url.href
}

// Nothing listens on port 1
const wrongPort = urlWith(url => (url.port = '1'))
const wrongPassword = urlWith(url => (url.password = password))
const uriWithPassword = (unescaped: string) =>
  `mysql://root:${unescaped}@${hostname}:1`

interface ConnectionError extends Error {
  code?: string
  help?: string
}

const loggerFactory = () => Mock.ofType<Logger>().object

/**
 * Configures a bus and calls its methods
 * @returns what they reject with, or what configuring it threw
 */
const failuresOf = async (
  connection: PoolOptions,
  methods: ('initialize' | 'provision')[],
  pool?: Pool
): Promise<ConnectionError[]> => {
  const errors: ConnectionError[] = []
  let persistence: MysqlPersistence
  try {
    persistence = new MysqlPersistence({ connection, databaseName }, pool)
  } catch (error) {
    return [error as ConnectionError]
  }
  const bus = Bus.configure()
    .withLogger(loggerFactory)
    .withPersistence(persistence)
    .build()
  for (const method of methods) {
    await bus[method]().catch((error: ConnectionError) => errors.push(error))
  }
  await bus.dispose()
  return errors
}

describe('MysqlPersistence', () => {
  describe.each([
    {
      part: 'port',
      uri: wrongPort,
      address: `${hostname}:1`,
      properties: { code: 'ECONNREFUSED' }
    },
    {
      part: 'password',
      uri: wrongPassword,
      address: `${hostname}:${port}`,
      properties: { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 }
    }
  ])(
    'when it cannot connect because of a wrong $part',
    ({ uri, address, properties }) => {
      const summary = `MysqlPersistence can't connect to MySQL at ${address}. Check its \`connection\` setting: `
      let errors: ConnectionError[]

      beforeAll(async () => {
        errors = await failuresOf({ uri }, [
          'initialize',
          'provision',
          'initialize'
        ])
      })

      it("should throw the driver's own error each time", () => {
        expect(errors).toHaveLength(3)
        for (const error of errors) {
          expect(error).toMatchObject(properties)
        }
      })

      it('should name the adapter, the address and the setting once', () => {
        for (const { message, stack, help } of errors) {
          expect(message.split(summary)).toEqual(['', expect.any(String)])
          expect(stack).toContain(message)
          expect(help).toContain('`connection`')
        }
      })

      it('should not have the password on it', () => {
        for (const error of errors) {
          expect(
            inspect(error, { depth: null, showHidden: true })
          ).not.toContain(password)
        }
      })
    }
  )

  describe('when a pool of its own cannot connect', () => {
    let error: ConnectionError | undefined

    beforeAll(async () => {
      ;[error] = await failuresOf(
        {},
        ['initialize'],
        createPool({ uri: wrongPort })
      )
    })

    it('should name the address of the pool', () => {
      expect(error).toMatchObject({
        code: 'ECONNREFUSED',
        message: expect.stringContaining(`at ${hostname}:1. `)
      })
    })
  })

  describe.each([
    ['#', uriWithPassword(`${password}#x`)],
    ['# after digits', uriWithPassword(`123#${password}`)],
    ['/ after digits', uriWithPassword(`123/${password}`)],
    ['? after digits', uriWithPassword(`123?${password}`)]
  ])('when a password has an unescaped %s', (_character, uri) => {
    let error: ConnectionError | undefined

    beforeAll(async () => {
      ;[error] = await failuresOf({ uri }, ['initialize'])
    })

    it('should say that it has to be percent-encoded', () => {
      expect(error?.message).toContain(
        "MysqlPersistence can't connect to MySQL. Check that the `uri` in its `connection` setting is a valid URL, with characters such as # and / in the password percent-encoded"
      )
    })

    it('should not have any of the password on it', () => {
      const text = inspect(error, { depth: null, showHidden: true })
      expect(text).not.toContain(password)
      expect(text).not.toContain('root:123')
    })
  })

  /**
   * Connects with sockets that record what they're told about TCP keepalive: its delay in milliseconds, or `off`. Whether
   * it then ends a query can't be tested here, as the server's host has to go away.
   */
  describe('when it connects', () => {
    let setKeepAlive: jest.SpyInstance

    beforeEach(() => {
      setKeepAlive = jest.spyOn(Socket.prototype, 'setKeepAlive')
    })

    afterEach(() => setKeepAlive.mockRestore())

    const connectWith = async (settings: PoolOptions) => {
      const sut = new MysqlPersistence({
        connection: { uri: mysqlUrl, ...settings },
        databaseName
      })
      sut.prepare({ loggerFactory })
      const transaction = await sut.beginTransaction()
      await transaction.rollback()
      await sut.dispose()
      return setKeepAlive.mock.calls
    }

    it('should turn TCP keepalive on', async () => {
      expect(await connectWith({})).toEqual([[true, 10_000]])
    })

    it('should keep the delay it is given', async () => {
      expect(await connectWith({ keepAliveInitialDelay: 60_000 })).toEqual([
        [true, 60_000]
      ])
    })

    it('should leave it off if it is turned off', async () => {
      expect(await connectWith({ enableKeepAlive: false })).toEqual([])
    })

    it('should use a function that creates the sockets', async () => {
      let numCreated = 0
      const stream = () => {
        numCreated++
        return connect(Number(port), hostname)
      }
      await connectWith({ stream })
      expect(numCreated).toEqual(1)
    })
  })

  describe.each([
    ['an idle connection', false, 'debug'],
    ['the connection of a transaction', true, 'warn']
  ])('when the server closes %s', (_, isInUse, level) => {
    const logs = recordLogs()
    let isUsable: boolean

    beforeAll(async () => {
      const mysql = createTestPool()
      const pool = createPool({ uri: mysqlUrl, connectionLimit: 1 })
      const sut = new MysqlPersistence({ connection: {}, databaseName }, pool)
      sut.prepare({ loggerFactory: logs.loggerFactory })
      const [rows] = await pool.query('select connection_id() as id')
      const transaction = await sut.beginTransaction()
      if (!isInUse) {
        await transaction.rollback()
      }
      await mysql.query(`kill ${(rows as { id: number }[])[0].id}`)
      await new Promise(resolve => setTimeout(resolve, 200))
      if (isInUse) {
        await transaction.rollback().catch(() => undefined)
      }
      const next = await sut.beginTransaction()
      await next.commit()
      isUsable = true
      await sut.dispose()
      await mysql.end()
    })

    it('should keep running, and connect again', () => {
      expect(isUsable).toEqual(true)
    })

    it(`should log it once, at ${level}`, () => {
      expect(logs.holding('connection to MySQL')).toEqual([
        expect.stringMatching(new RegExp(`^${level} `))
      ])
    })
  })
})
