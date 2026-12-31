/**
 * Thrown by `initialize()` and `provision()` when a setting of the pool, its sessions or the server would change or leave
 * out data, or make every write fail
 */
export class DatabaseSettingNotSupported extends Error {
  /**
   * @param setting the name of the setting, such as `charset`
   * @param reason what goes wrong with it
   * @param help how to fix it
   */
  constructor(
    readonly setting: string,
    readonly reason: string,
    readonly help: string
  ) {
    super(
      `MysqlPersistence can't use its connections with this ${setting}: ${reason}`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
