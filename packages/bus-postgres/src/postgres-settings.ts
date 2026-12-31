import { Logger, serializeError } from '@node-ts/bus-core'
import { PostgresConnections } from './postgres-connections'
import { connectWith } from './postgres-sql'

/**
 * The encodings of a session or database with which Postgres stores and returns text as `pg` writes it, which is always as
 * UTF-8. With `SQL_ASCII` it doesn't convert anything, and `UNICODE` is another name for `UTF8`.
 */
const UTF8_ENCODINGS = ['UTF8', 'UNICODE']
const UNCONVERTED = 'SQL_ASCII'

interface Encodings {
  client_encoding: string
  server_encoding: string
}

const SELECT_ENCODINGS = `current_setting('client_encoding') as client_encoding,
  current_setting('server_encoding') as server_encoding`

/**
 * Logs an error if text would be stored as other text. It isn't refused in 2.x, since a service whose connections all have
 * the same encoding reads its text back as it was.
 */
const logUnsupportedEncoding = (
  adapterName: string,
  { client_encoding, server_encoding }: Encodings,
  logger: Logger
): void => {
  if (
    server_encoding !== UNCONVERTED &&
    ![...UTF8_ENCODINGS, UNCONVERTED].includes(client_encoding.toUpperCase())
  ) {
    logger.error(
      `The client_encoding of the connections of ${adapterName} was set to ${client_encoding}, so Postgres stores text other than ASCII as something else`,
      {
        setting: 'client_encoding',
        consequences:
          "pg always sends UTF-8. Connections with this same setting read the text back as it was. Any other, such as another service's or psql's, reads it garbled, and finds no workflow by it.",
        help: "Don't only remove \"set client_encoding\": the bus would no longer find what's stored. Stop the services that use the schema and repair its rows first, then remove it from all of them. From 3.0, the bus won't start with it. See https://node-ts.github.io/bus/persistence/postgres#client-encoding"
      }
    )
  }
}

/**
 * Looks for the schema of an adapter, as the first statement that it runs, and checks the session's settings with it, so
 * that takes no other
 * @param adapterName the adapter's class
 * @returns whether the schema exists
 * @throws the error of pg or Node.js if it can't connect, with what to check in its message and `help`
 */
export const findSchema = async (
  adapterName: string,
  connections: PostgresConnections,
  schemaName: string,
  logger: Logger
): Promise<boolean> => {
  const { rows } = await connectWith(adapterName, connections.pool, async () =>
    connections.query<Encodings & { schema_exists: boolean }>(
      `select exists (select 1 from pg_namespace where nspname = $1) as schema_exists,
        ${SELECT_ENCODINGS};`,
      [schemaName]
    )
  )
  const [{ schema_exists, ...encodings }] = rows
  logUnsupportedEncoding(adapterName, encodings, logger)
  return schema_exists
}

/**
 * Checks the session's settings for an adapter that doesn't verify its resources. That isn't waited for, since a bus can
 * then start while its database is away.
 * @param adapterName the adapter's class
 */
export const logSettingsLater = (
  adapterName: string,
  connections: PostgresConnections,
  logger: Logger
): void => {
  void connections
    .query<Encodings>(`select ${SELECT_ENCODINGS};`)
    .then(({ rows: [encodings] }) =>
      logUnsupportedEncoding(adapterName, encodings, logger)
    )
    .catch((error: unknown) =>
      logger.debug('Could not check the settings of a Postgres connection', {
        error: serializeError(error)
      })
    )
}
