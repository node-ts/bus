/**
 * Thrown by `provision()` when it can't add the column and index of a looked-up field to the table of a workflow, because
 * transactions that use the table kept it locked. It gives up rather than wait, since every message of the workflow would
 * wait behind it.
 */
export class WorkflowTableLocked extends Error {
  readonly help =
    'With withOutbox(), each message being handled holds such a transaction, so provision again when no handler that takes long is running. "show processlist" shows the connections that are open. What was added before stays.'

  /**
   * @param table the quoted name of the table, with its database
   * @param field the field of the workflow state that it couldn't index
   * @param tries how many times it tried
   */
  constructor(
    readonly table: string,
    readonly field: string,
    readonly tries: number
  ) {
    super(
      `MysqlPersistence can't index the field "${field}" of ${table}, because other transactions kept the table locked each of the ${tries} times it tried`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
