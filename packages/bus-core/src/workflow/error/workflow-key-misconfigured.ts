/**
 * Thrown by `bus.initialize()`, `bus.provision()` and `testWorkflow()` when the mappings that a workflow's `startedBy`
 * handlers were given can't be used together, or one lacks something, such as `ifRunning`
 */
export class WorkflowKeyMisconfigured extends Error {
  readonly help =
    "Give every startedBy() of the workflow a mapping, or none: { lookup, mapsTo, ifRunning: 'ignore' | 'continue' }, all" +
    ' with the same mapsTo and ifRunning. A message that starts the workflow finds a running instance by itself with' +
    " ifRunning: 'continue', so it needs no when(). See" +
    ' https://node-ts.github.io/bus/guide/workflows/creating-a-workflow#one-instance-for-each-key'

  /**
   * @param workflowName The name of the workflow
   * @param problem What's wrong with its mappings
   */
  constructor(
    readonly workflowName: string,
    readonly problem: string
  ) {
    super(`Workflow ${workflowName} can't be started by a key: ${problem}`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
