/**
 * Thrown by `bus.listParkedMessages()`, `bus.replayParkedMessages()` and `bus.removeParkedMessages()` when the
 * persistence of the bus can't park messages
 */
export class ParkingNotSupported extends Error {
  readonly help: string

  /**
   * @param persistenceName the class name of the bus' persistence, such as `MyPersistence`
   */
  constructor(readonly persistenceName: string) {
    super(`${persistenceName} can't park messages, so it has none to list`)
    this.help = `Configure a persistence that can with withPersistence(), such as PostgresPersistence from @node-ts/bus-postgres or MongodbPersistence from @node-ts/bus-mongodb, or implement recordRefusedOutgoingMessages(), listParkedOutgoingMessages(), replayParkedOutgoingMessages() and removeParkedOutgoingMessages() in ${persistenceName}. If it comes from a package, update that.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
