/**
 * Thrown by `provision()` when it can't add a column to the outgoing messages table, because transactions that use the
 * table kept it locked. It gives up rather than wait, since the messages of every bus would wait behind it.
 */
export class OutgoingMessagesTableLocked extends Error {
  readonly help: string

  /**
   * @param table the quoted name of the table, with its schema
   * @param column the column it couldn't add
   * @param tries how many times it tried
   */
  constructor(
    readonly table: string,
    readonly column: string,
    readonly tries: number
  ) {
    super(
      `PostgresPersistence can't add the column "${column}" to ${table}, because other transactions kept the table locked each of the ${tries} times it tried`
    )
    this.help = `Nothing was changed. With withOutbox(), each message being handled holds such a transaction, so provision again when no handler that takes long is running. pg_stat_activity shows the transactions that are open.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
