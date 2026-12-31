/**
 * Thrown by `bus.initialize()` when the bus is configured with `withDelayedDelivery({ parkAfterRefusals })`, and by
 * `bus.listParkedMessages()`, `bus.replayParkedMessages()` and `bus.removeParkedMessages()`, when the persistence of the
 * bus can't park messages
 */
export class ParkingNotSupported extends Error {
  readonly help: string

  /**
   * @param persistenceName the class name of the bus' persistence, such as `MyPersistence`
   */
  constructor(readonly persistenceName: string) {
    super(
      `${persistenceName} can't park messages, which withDelayedDelivery({ parkAfterRefusals }) and the methods for parked messages need`
    )
    this.help = `Leave parkAfterRefusals out to retry refused messages for as long as they're stored. Or configure a persistence that can park them with withPersistence(), such as PostgresPersistence from @node-ts/bus-postgres, MysqlPersistence from @node-ts/bus-mysql or MongodbPersistence from @node-ts/bus-mongodb, or implement recordRefusedOutgoingMessages(), listParkedOutgoingMessages(), replayParkedOutgoingMessages() and removeParkedOutgoingMessages() in ${persistenceName}. If it comes from a package, update that.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
