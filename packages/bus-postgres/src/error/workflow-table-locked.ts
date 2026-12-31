/**
 * Thrown by `provision()` when it can't add what keeps a workflow's keys unique to the workflow's table, because
 * transactions that use the table kept it locked. It gives up rather than wait, since every message of the workflow would
 * wait behind it.
 */
export class WorkflowTableLocked extends Error {
  readonly help: string

  /**
   * @param table the quoted name of the table, with its schema
   * @param adds what it couldn't add, such as `column "workflow_key"`
   * @param tries how many times it tried
   */
  constructor(
    readonly table: string,
    readonly adds: string,
    readonly tries: number
  ) {
    super(
      `PostgresPersistence can't add the ${adds} to ${table}, because other transactions kept the table locked each of the ${tries} times it tried`
    )
    this.help = `What was already added stays, so provision again when no handler that takes long is running: with withOutbox(), each message that uses the workflow holds such a transaction. pg_stat_activity shows the transactions that are open.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
