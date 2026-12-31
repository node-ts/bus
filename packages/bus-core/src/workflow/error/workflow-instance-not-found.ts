/**
 * Thrown when a message that a workflow handles with `ifNotFound: 'retry'` finds no instance, such as when it arrives
 * before the message that starts the workflow. The message is retried until there is one, or the recoverability policy
 * dead-letters it.
 */
export class WorkflowInstanceNotFound extends Error {
  readonly help: string

  /**
   * @param workflowName The name of the workflow
   * @param messageName The `$name` of the message
   * @param mapsTo The field of the workflow state that instances are looked up by
   */
  constructor(
    readonly workflowName: string,
    readonly messageName: string,
    readonly mapsTo: string
  ) {
    super(
      `No instance of workflow ${workflowName} has the ${mapsTo} of ${messageName} yet`
    )
    this.help =
      `The message is retried, since it may have arrived early. If it's dead-lettered, check that the workflow was started` +
      ` for it, that its lookup returns a value of the type ${mapsTo} has in the state, and that the instance wasn't` +
      ' deleted once it completed.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
