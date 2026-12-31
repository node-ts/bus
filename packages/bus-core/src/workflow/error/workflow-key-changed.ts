/**
 * Thrown when a workflow handler returns another value for the field that holds the workflow's key. The state isn't saved:
 * messages for the key wouldn't find the instance any more, and nor could they start another. The default recoverability
 * policy dead-letters the message at once, since the handler would do the same again.
 */
export class WorkflowKeyChanged extends Error {
  readonly help: string

  /**
   * @param workflowName The name of the workflow
   * @param mapsTo The field of the workflow state that holds the key
   */
  constructor(
    readonly workflowName: string,
    readonly mapsTo: string
  ) {
    super(
      `A handler of workflow ${workflowName} returned another value for ${mapsTo}, which holds the workflow's key`
    )
    this.help =
      `Leave ${mapsTo} out of what the handler returns: the bus sets it to what lookup returned. If lookup changes the` +
      " message's value, such as to lower case, a handler that returns the message's own value changes the key."

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
