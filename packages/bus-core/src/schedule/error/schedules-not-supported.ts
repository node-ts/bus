/**
 * Thrown by `build()` when the bus has schedules, but its persistence can't run transactions, store outgoing messages or
 * remove old inbox records
 */
export class SchedulesNotSupported extends Error {
  readonly help: string

  /**
   * @param persistenceName the class name of the bus' persistence, such as `MyPersistence`
   */
  constructor(readonly persistenceName: string) {
    super(
      `withSchedule() needs a persistence that supports transactions, but ${persistenceName} doesn't`
    )
    this.help = `Configure one that does with withPersistence(), such as PostgresPersistence from @node-ts/bus-postgres, MysqlPersistence from @node-ts/bus-mysql or MongodbPersistence from @node-ts/bus-mongodb, or implement beginTransaction(), removeIncomingMessagesBefore(), storeOutgoingMessages(), claimDueOutgoingMessages(), deleteOutgoingMessages() and releaseOutgoingMessages() in ${persistenceName}.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
