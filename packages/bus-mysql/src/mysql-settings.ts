import { RowDataPacket } from 'mysql2/promise'
import { DatabaseSettingNotSupported } from './error'
import { ErrorNumber, hasErrorNumber, Queryable, run } from './mysql-sql'

/**
 * Text that only `utf8mb4` has all of, and that no other character set writes the same
 */
const TEXT = 'é€😀'
const TEXT_HEX = Buffer.from(TEXT).toString('hex')

const createCharsetError = (): DatabaseSettingNotSupported =>
  new DatabaseSettingNotSupported(
    'charset',
    "text doesn't arrive as it was sent",
    'Leave `charset` out of the settings of the pool, or set it to "utf8mb4". Don\'t run "set names", or set a character_set variable, on the connections of a pool you pass in.'
  )

/**
 * Checks that what the persistence writes and reads arrives as it is, whatever settings the application gave the pool, its
 * sessions or the server. The other settings that matter are overridden in the statements themselves.
 * @throws DatabaseSettingNotSupported if it doesn't, naming the setting
 */
export const assertSettingsSupported = async (
  connection: Queryable
): Promise<void> => {
  // Sends and reads text, rather than only look at the character sets, since the driver has one of its own too
  const [{ writtenHex, read, hasNoLimit }] = await run<
    ({
      writtenHex: string | Buffer
      read: string | Buffer
      hasNoLimit: number
    } & RowDataPacket)[]
  >(
    connection,
    `select hex(?) as writtenHex, convert(x'${TEXT_HEX}' using utf8mb4) as \`read\`,
      @@sql_select_limit = 18446744073709551615 as hasNoLimit`,
    [TEXT]
  ).catch((error: unknown) => {
    throw hasErrorNumber(error, ErrorNumber.ImpossibleConversion)
      ? createCharsetError()
      : error
  })
  // With a character set of `binary`, the driver returns bytes rather than text
  if (
    typeof writtenHex !== 'string' ||
    writtenHex.toLowerCase() !== TEXT_HEX ||
    read !== TEXT
  ) {
    throw createCharsetError()
  }
  if (!hasNoLimit) {
    throw new DatabaseSettingNotSupported(
      'sql_select_limit',
      'statements that read rows would leave some out',
      'Leave sql_select_limit at its default, on the server and on the connections of a pool you pass in'
    )
  }
  const variables = await run<
    ({ Variable_name: string; Value: string } & RowDataPacket)[]
  >(
    connection,
    "show session variables where variable_name in ('log_bin', 'binlog_format')"
  )
  const settings = new Map(
    variables.map(({ Variable_name: name, Value: value }) => [name, value])
  )
  if (
    settings.get('log_bin') === 'ON' &&
    settings.get('binlog_format') === 'STATEMENT'
  ) {
    throw new DatabaseSettingNotSupported(
      'binlog_format',
      'with STATEMENT, the server refuses every write of a read committed transaction',
      'Set binlog_format to ROW or MIXED on the server'
    )
  }
}
