/**
 * Thrown when the `lookup` of a `startedBy` mapping returns no key that can be stored for a message. The message is
 * dead-lettered at once, without asking the recoverability policy, since a retry would find the same.
 */
export class WorkflowKeyInvalid extends Error {
  readonly help: string

  /**
   * @param workflowName The name of the workflow
   * @param messageName The `$name` of the message
   * @param mapsTo The field of the workflow state that holds the key
   * @param problem What `lookup` returned, by its type or length. Never the value, since errors are logged.
   */
  constructor(
    readonly workflowName: string,
    readonly messageName: string,
    readonly mapsTo: string,
    readonly problem: string
  ) {
    super(
      `${messageName} can't start workflow ${workflowName}: its lookup for ${mapsTo} returned ${problem}`
    )
    this.help =
      `The lookup must return text of 1 to 512 characters, a finite number, a bigint, a boolean or a valid Date. If` +
      ` ${messageName} can arrive without a key, send it as another message or handle it with a handler. The message's` +
      ' other handlers were dropped with it, so replay it from the dead letter queue once the lookup is fixed.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
