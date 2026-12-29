/**
 * Thrown when a workflow is registered with the bus twice, or the states of two workflows have the same `$name`, which
 * they'd be stored under together. `withWorkflow()` throws it if it can tell, and otherwise `provision()` or
 * `initialize()`, which read the state of a class workflow.
 */
export class WorkflowNameAlreadyRegistered extends Error {
  readonly help: string

  /**
   * @param workflowName The name of the class that was registered twice, or the `$name` that the states share
   * @param workflows The two workflows whose states share it, each with the messages it handles, since a minifier can
   * remove class names. It's empty when one workflow was registered twice.
   */
  constructor(
    readonly workflowName: string,
    readonly workflows: readonly string[] = []
  ) {
    super(
      workflows.length
        ? `Attempted to register two workflows whose states have the same $name (${workflowName}):` +
            ` ${workflows.join(' and ')}`
        : `Attempted to register two workflows with the same name (${workflowName})`
    )
    this.help = workflows.length
      ? `State is stored and found by its $name, so each workflow would find and change the other's instances. Give` +
        ` each workflow a state class with its own $name, or combine them into one workflow. If they're the same` +
        ` workflow, such as from two copies of its module, register it once. Instances that are already saved are only` +
        ` found under their old $name.`
      : `Register ${workflowName} only once.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
