/**
 * Thrown by `initialize()` when a session setting of the pool's connections would change the data that's stored
 */
export class DatabaseSettingNotSupported extends Error {
  /**
   * @param adapterName the adapter the pool belongs to, `PostgresPersistence` or `PostgresTransport`
   * @param setting the name of the setting, such as `client_encoding`
   * @param reason what goes wrong with it
   * @param help how to fix it
   */
  constructor(
    readonly adapterName: string,
    readonly setting: string,
    readonly reason: string,
    readonly help: string
  ) {
    super(
      `${adapterName} can't use its connections with this ${setting}: ${reason}`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
