/**
 * Thrown by `initialize()` and `provision()` when the database is too old to have `select ... for update skip locked`,
 * which claiming stored messages needs
 */
export class DatabaseVersionNotSupported extends Error {
  readonly help =
    'Use MySQL 8.4 or MariaDB 10.11, or a later version. Those are the oldest that MysqlPersistence is tested with.'

  /**
   * @param version the version, as the server says it
   */
  constructor(readonly version: string) {
    super(
      `MysqlPersistence doesn't support version ${version} of the database, which has no "skip locked"`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
