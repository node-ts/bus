/**
 * Thrown when the configured `databaseName` can't be the name of a MySQL database
 */
export class InvalidDatabaseName extends Error {
  readonly help =
    'Set `databaseName` in the configuration of MysqlPersistence to a name of 1 to 64 characters, without null characters or a space at the end'

  /**
   * @param databaseName the name it was given
   */
  constructor(readonly databaseName: string) {
    super(`Invalid MySQL database name: ${JSON.stringify(databaseName)}`)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
