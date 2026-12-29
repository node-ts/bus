/**
 * Thrown by a persistence's `provision()` and `initialize()` when a workflow state would be stored under a name that
 * the bus' own tables or collections use, such as `inbox`. It's thrown before anything is created or connected.
 */
export class WorkflowStateNameReserved extends Error {
  readonly help =
    "Give the state another $name, such as one that starts with the application's: readonly $name =" +
    " 'my-app/inbox'. If instances saved by an earlier version are still running, see" +
    ' https://github.com/node-ts/bus/blob/master/MIGRATING.md before you deploy the change.'

  /**
   * @param workflowStateName The `$name` of the workflow state
   * @param reservedName The table or collection the state would be stored in
   * @param reservedFor The class that uses the name, such as `PostgresPersistence`
   */
  constructor(
    readonly workflowStateName: string,
    readonly reservedName: string,
    readonly reservedFor: string
  ) {
    super(
      `Workflow state ${workflowStateName} can't be stored as ${reservedName}, a name that's reserved for ${reservedFor}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
