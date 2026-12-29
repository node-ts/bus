/**
 * Thrown when a workflow's state doesn't have its `$name` as a field, such as when it's a getter. Only fields are saved
 * with the state, so its instances couldn't be found again. `defineWorkflow` throws it, and for a class workflow
 * `provision()` or `initialize()`, before any message is received.
 */
export class WorkflowStateNameNotField extends Error {
  readonly help =
    "Declare it as a field of the state class, such as readonly $name = 'my-app/order-state', or set it in the" +
    ' constructor. A getter, accessor or prototype property is not saved with the state, so messages would not find its' +
    ' instances. If instances saved by an earlier version are still running, see' +
    ' https://github.com/node-ts/bus/blob/master/MIGRATING.md before you deploy the change.'

  /**
   * @param workflowStateTypeName The name of the state class, which is empty if a minifier removed it
   * @param workflowStateName The `$name` that was read from the state
   */
  constructor(
    readonly workflowStateTypeName: string,
    readonly workflowStateName: string
  ) {
    super(
      `The $name (${workflowStateName}) of workflow state ${workflowStateTypeName || 'class with no name'} isn't a field`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
