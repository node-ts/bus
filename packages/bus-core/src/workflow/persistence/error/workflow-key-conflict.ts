/**
 * Thrown by a persistence when a new workflow state is inserted with a key that another has, such as when two messages
 * start a workflow for the same key at once. The message is retried, and then finds the other's instance.
 */
export class WorkflowKeyConflict extends Error {
  readonly help: string =
    'Another message started the workflow for the same key first. Retry the operation, which then finds that instance.' +
    " If it keeps failing, a completed instance may have had its key's field changed or removed by hand: delete its row," +
    ' or clear its key too.'

  /**
   * @param workflowStateName the `$name` of the workflow state being inserted
   * @param workflowId the `$workflowId` of the workflow state being inserted
   * @param cause the database's own error, if it refused the insert with one. Leave out one that quotes the key.
   */
  constructor(
    readonly workflowStateName: string,
    readonly workflowId: string,
    cause?: unknown
  ) {
    super('Workflow key conflict', cause === undefined ? undefined : { cause })

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
