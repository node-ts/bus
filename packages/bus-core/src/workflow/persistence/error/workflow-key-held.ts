import { WorkflowKeyConflict } from './workflow-key-conflict'

/**
 * Thrown by a persistence when a new workflow state is inserted with a key that a transaction which hasn't ended has
 * inserted, and it didn't end in the short time that the persistence waited for it. Another handler of the message that
 * started the workflow may take long, or its process may hang. The message is handled again a few seconds later, without
 * counting an attempt where the transport can do that, and isn't dead-lettered for it however often it happens.
 */
export class WorkflowKeyHeld extends WorkflowKeyConflict {
  override readonly help: string =
    "The message is tried again until the transaction ends, and this alone never dead-letters it. If that's often or takes" +
    ' long, look for a slow handler of a message that starts the workflow: with withOutbox(), the key is held until all' +
    " handlers of that message have finished. Also look for a process that hangs, whose transaction the database's own" +
    ' limits can end.'

  /**
   * @param workflowStateName the `$name` of the workflow state being inserted
   * @param workflowId the `$workflowId` of the workflow state being inserted
   * @param cause the database's own error, if it has one. Leave out one that quotes the key.
   */
  constructor(workflowStateName: string, workflowId: string, cause?: unknown) {
    super(workflowStateName, workflowId, cause)
    this.message =
      'Workflow key held by a transaction that has not ended, such as that of a message whose handlers are still running'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
