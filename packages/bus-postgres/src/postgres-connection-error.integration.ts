import { Bus, Logger } from '@node-ts/bus-core'
import { inspect } from 'node:util'
import { DatabaseError, Pool } from 'pg'
import { Mock } from 'typemoq'
import { PostgresPersistence } from './postgres-persistence'
import { PostgresTransport } from './postgres-transport'

const postgresUrl =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const schemaName = 'connection_error_tests'
const password = 'not-the-password'

/**
 * The URL of the test database with one part of it changed
 */
const urlWith = (change: (url: URL) => void): string => {
  const url = new URL(postgresUrl)
  change(url)
  return url.toString()
}

// Nothing listens on port 1
const wrongPort = urlWith(url => (url.port = '1'))
// Not only a wrong password, since a server that trusts local connections, as in CI, doesn't ask for it
const wrongUser = urlWith(url => {
  url.username = 'no_such_user'
  url.password = password
})
const wrongDatabase = urlWith(url => (url.pathname = '/no_such_database'))

const { hostname } = new URL(postgresUrl)
const urlWithPassword = (unescaped: string) =>
  `postgres://postgres:${unescaped}@${hostname}:1/postgres`

const ADAPTERS = {
  PostgresPersistence: (connectionString: string, pool?: Pool) =>
    Bus.configure().withPersistence(
      new PostgresPersistence(
        { schemaName, connection: { connectionString } },
        pool
      )
    ),
  PostgresTransport: (connectionString: string, pool?: Pool) =>
    Bus.configure().withTransport(
      new PostgresTransport(
        {
          queueName: 'connection-error-tests',
          schemaName,
          connection: { connectionString }
        },
        pool
      )
    )
}

type Method = 'initialize' | 'provision'

interface ConnectionError extends Error {
  code?: string
  help?: string
}

describe('Postgres connection errors', () => {
  describe.each(Object.entries(ADAPTERS))(
    'when %s cannot connect',
    (adapterName, configure) => {
      const failuresOf = async (
        connectionString: string,
        methods: Method[],
        pool?: Pool
      ): Promise<ConnectionError[]> => {
        const bus = configure(connectionString, pool)
          .withLogger(() => Mock.ofType<Logger>().object)
          .build()
        const errors: ConnectionError[] = []
        try {
          for (const method of methods) {
            await bus[method]().catch((error: ConnectionError) =>
              errors.push(error)
            )
          }
        } finally {
          await bus.dispose()
        }
        return errors
      }

      describe.each([
        {
          part: 'port',
          connectionString: wrongPort,
          type: undefined,
          driverMessage: /connect ECONNREFUSED \S+:1$/,
          properties: {
            code: 'ECONNREFUSED',
            errno: expect.any(Number),
            syscall: 'connect',
            address: expect.any(String),
            port: 1
          }
        },
        {
          part: 'user',
          connectionString: wrongUser,
          type: DatabaseError,
          driverMessage: /"no_such_user"/,
          properties: {
            name: 'error',
            // 28P01 if the server asks for a password, or else 28000
            code: expect.stringMatching(/^28/),
            severity: 'FATAL'
          }
        },
        {
          part: 'database',
          connectionString: wrongDatabase,
          type: DatabaseError,
          driverMessage: /database "no_such_database" does not exist$/,
          properties: { name: 'error', code: '3D000', severity: 'FATAL' }
        }
      ])(
        'because of a wrong $part',
        ({ connectionString, type, driverMessage, properties }) => {
          const summary = `${adapterName} can't connect to Postgres at ${new URL(connectionString).host}. Check its \`connection\` setting: `
          let errors: ConnectionError[]

          beforeAll(async () => {
            errors = await failuresOf(connectionString, [
              'initialize',
              'provision',
              'initialize'
            ])
          })

          it("should throw the driver's own error each time", () => {
            expect(errors).toHaveLength(3)
            for (const error of errors) {
              expect(error).toMatchObject(properties)
              if (type) {
                expect(error).toBeInstanceOf(type)
              }
            }
          })

          it('should name the adapter, the address and the setting once', () => {
            for (const { message, stack, help } of errors) {
              expect(message.split(summary)).toEqual([
                '',
                expect.stringMatching(driverMessage)
              ])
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

      describe('with a pool of its own', () => {
        let error: ConnectionError | undefined

        beforeAll(async () => {
          const pool = new Pool({ connectionString: wrongPort })
          ;[error] = await failuresOf(postgresUrl, ['initialize'], pool)
          // The persistence ends the pool it's given, and the transport doesn't
          if (!pool.ended) {
            await pool.end()
          }
        })

        it('should name the address of the pool', () => {
          expect(error).toMatchObject({
            code: 'ECONNREFUSED',
            message: expect.stringContaining(
              `${adapterName} can't connect to Postgres at ${hostname}:1. `
            )
          })
        })
      })

      describe.each([
        ['#', urlWithPassword(`${password}#x`)],
        ['# after digits', urlWithPassword(`123#${password}`)],
        ['/ after digits', urlWithPassword(`123/${password}`)],
        ['? after digits', urlWithPassword(`123?${password}`)]
      ])(
        'because of a password with an unescaped %s',
        (_character, connectionString) => {
          let error: ConnectionError | undefined

          beforeAll(async () => {
            ;[error] = await failuresOf(connectionString, ['initialize'])
          })

          it('should say that it has to be percent-encoded', () => {
            expect(error?.message).toMatch(
              `${adapterName} can't connect to Postgres. Check that the connection string in its \`connection\` setting is a valid URL, with characters such as # and / in the password percent-encoded: `
            )
          })

          it('should not have any of the password on it', () => {
            const text = inspect(error, { depth: null, showHidden: true })
            expect(text).not.toContain(password)
            expect(text).not.toContain('postgres:123')
          })
        }
      )

      describe('because of a certificate that does not exist', () => {
        let error: ConnectionError | undefined

        beforeAll(async () => {
          ;[error] = await failuresOf(
            urlWith(url =>
              url.searchParams.set('sslrootcert', '/no/such/file.pem')
            ),
            ['initialize']
          )
        })

        it('should name the adapter and the setting', () => {
          expect(error).toMatchObject({
            code: 'ENOENT',
            message: expect.stringContaining(
              `${adapterName} can't connect to Postgres. Check its \`connection\` setting: ENOENT`
            )
          })
        })
      })
    }
  )
})
