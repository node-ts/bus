/**
 * Thrown when a workflow class is registered with the bus twice, or two workflows declared with `defineWorkflow` whose
 * states have the same `$name`
 */
export class WorkflowNameAlreadyRegistered extends Error {
  readonly help: string

  /**
   * @param workflowName The name of the class, or the `$name` of the state
   */
  constructor(readonly workflowName: string) {
    super(
      `Attempted to register two workflows with the same name (${workflowName})`
    )
    this.help =
      `Register ${workflowName} only once. Workflows declared with defineWorkflow are identified by the $name of` +
      ` their state, so if they're two different ones, rename one of the states.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
