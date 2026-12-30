import { Bus, Logger } from '@node-ts/bus-core'
import { Mock } from 'typemoq'
import { PostgresConnectionFailed } from './error'
import { PostgresPersistence } from './postgres-persistence'
import { PostgresTransport } from './postgres-transport'

const postgresUrl =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const schemaName = 'connection_failed_tests'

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
  url.password = 'not-the-password'
})
const wrongDatabase = urlWith(url => (url.pathname = '/no_such_database'))

const ADAPTERS = {
  PostgresPersistence: (connectionString: string) =>
    Bus.configure().withPersistence(
      new PostgresPersistence({ schemaName, connection: { connectionString } })
    ),
  PostgresTransport: (connectionString: string) =>
    Bus.configure().withTransport(
      new PostgresTransport({
        queueName: 'connection-failed-tests',
        schemaName,
        connection: { connectionString }
      })
    )
}

describe('PostgresConnectionFailed', () => {
  describe.each(Object.entries(ADAPTERS))(
    'when %s cannot connect',
    (adapterName, configure) => {
      const failureOf = async (
        connectionString: string,
        method: 'initialize' | 'provision'
      ): Promise<unknown> => {
        const bus = configure(connectionString)
          .withLogger(() => Mock.ofType<Logger>().object)
          .build()
        try {
          return await bus[method]().then(
            () => undefined,
            (error: unknown) => error
          )
        } finally {
          await bus.dispose()
        }
      }

      it.each([
        ['port', wrongPort, 'ECONNREFUSED'],
        // 28P01 if the server asks for a password, or else 28000
        ['user', wrongUser, expect.stringMatching(/^28/)],
        ['database', wrongDatabase, '3D000']
      ])(
        'should name itself and its setting for a wrong %s',
        async (_part, connectionString, code) => {
          const { host } = new URL(connectionString)
          for (const method of ['initialize', 'provision'] as const) {
            const error = await failureOf(connectionString, method)
            expect(error).toBeInstanceOf(PostgresConnectionFailed)
            expect(error).toMatchObject({
              message: expect.stringContaining(
                `${adapterName} can't connect to Postgres at ${host}: `
              ),
              help: expect.stringContaining('`connection`'),
              code
            })
            expect((error as Error).cause).toBeDefined()
          }
        }
      )

      it('should not repeat the password', async () => {
        const error = (await failureOf(
          wrongUser,
          'initialize'
        )) as PostgresConnectionFailed
        expect(error).toBeInstanceOf(PostgresConnectionFailed)
        expect(error.message + error.help).not.toContain('not-the-password')
      })
    }
  )
})
