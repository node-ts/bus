/**
 * Thrown by `provision()` when it can't add the index that keeps the keys of a workflow unique, because several instances
 * have the same key already. That takes an index that was dropped, or never finished, while the workflow was in use.
 */
export class WorkflowKeysDuplicated extends Error {
  readonly help: string

  /**
   * @param persistenceName the class name of the persistence, such as `PostgresPersistence`
   * @param stateLocation the table or collection of the workflow's state, as the database names it
   * @param keyField the column or field that holds the key
   */
  constructor(
    readonly persistenceName: string,
    readonly stateLocation: string,
    readonly keyField: string
  ) {
    super(
      `${persistenceName} can't add the unique index on ${keyField} to ${stateLocation}, because several workflow instances there have the same key`
    )
    this.help =
      `Stop the service, so that no more are started. Then group what's in ${stateLocation} by ${keyField} to find them,` +
      ` keep the ${keyField} of one of each, and remove it from the others or delete them. Provision again after that.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
