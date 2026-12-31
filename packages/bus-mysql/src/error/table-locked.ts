/**
 * Thrown by `provision()` when it can't add an index, or the column it's on, to a table that exists, such as that of a
 * field a workflow is now looked up by, or of its key, because transactions that use the table kept it locked. It gives up rather than wait, since everything
 * else that uses the table would wait behind it.
 */
export class TableLocked extends Error {
  readonly help =
    'With withOutbox(), each message being handled holds such a transaction, so provision again when no handler that takes long is running. "show processlist" shows the connections that are open. What was added before stays.'

  /**
   * @param table the quoted name of the table, with its database
   * @param index the index it couldn't add. That of a field that a workflow is looked up by has the field in its name, and that of its key
   * is `workflow_key`.
   * @param tries how many times it tried
   */
  constructor(
    readonly table: string,
    readonly index: string,
    readonly tries: number
  ) {
    super(
      `MysqlPersistence can't add the index ${index} to ${table}, because other transactions kept the table locked each of the ${tries} times it tried`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
