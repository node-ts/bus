/**
 * Thrown when the state of a workflow is larger than the server's `max_allowed_packet`. The server would close the
 * connection without saying why.
 */
export class WorkflowStateTooLarge extends Error {
  readonly help =
    'Raise max_allowed_packet on the server, which can be up to 1 GB, or keep less in the state, such as an id of what is stored elsewhere'

  /**
   * @param workflowStateName the `$name` of the state
   * @param workflowId the `$workflowId` of the instance
   * @param size the size of the state in bytes
   * @param maxAllowedPacket the server's limit in bytes
   */
  constructor(
    readonly workflowStateName: string,
    readonly workflowId: string,
    readonly size: number,
    readonly maxAllowedPacket: number
  ) {
    super(
      `The state of ${workflowStateName} ${workflowId} is ${size} bytes, which is over the server's max_allowed_packet of ${maxAllowedPacket}`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
