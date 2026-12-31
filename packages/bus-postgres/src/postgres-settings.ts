import { DatabaseSettingNotSupported } from './error'
import { PostgresConnections } from './postgres-connections'
import { connectWith } from './postgres-sql'

/**
 * The encodings of a session or database with which Postgres stores and returns text as `pg` writes it, which is always as
 * UTF-8. With `SQL_ASCII` it doesn't convert anything, and `UNICODE` is another name for `UTF8`.
 */
const UTF8_ENCODINGS = ['UTF8', 'UNICODE']
const UNCONVERTED = 'SQL_ASCII'

/**
 * Looks for the schema of an adapter, as the first statement that it runs, and checks the session's settings with it, so
 * that takes no other
 * @param adapterName the adapter's class
 * @returns whether the schema exists
 * @throws DatabaseSettingNotSupported if text would be stored as other text
 * @throws the error of pg or Node.js if it can't connect, with what to check in its message and `help`
 */
export const findSchema = async (
  adapterName: string,
  connections: PostgresConnections,
  schemaName: string
): Promise<boolean> => {
  const { rows } = await connectWith(adapterName, connections.pool, async () =>
    connections.query<{
      schema_exists: boolean
      client_encoding: string
      server_encoding: string
    }>(
      `select exists (select 1 from pg_namespace where nspname = $1) as schema_exists,
        current_setting('client_encoding') as client_encoding,
        current_setting('server_encoding') as server_encoding;`,
      [schemaName]
    )
  )
  const [{ schema_exists, client_encoding, server_encoding }] = rows
  if (
    server_encoding !== UNCONVERTED &&
    ![...UTF8_ENCODINGS, UNCONVERTED].includes(client_encoding.toUpperCase())
  ) {
    throw new DatabaseSettingNotSupported(
      adapterName,
      'client_encoding',
      `with ${client_encoding}, Postgres stores text other than ASCII as something else, since pg always sends UTF-8`,
      "Don't run \"set client_encoding\" on the connections of the pool, or set it to 'UTF8'. Text that was stored with it is still wrong after that: see https://node-ts.github.io/bus/persistence/postgres#session-settings"
    )
  }
  return schema_exists
}
