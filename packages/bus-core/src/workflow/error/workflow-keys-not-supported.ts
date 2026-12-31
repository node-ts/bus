/**
 * Why a persistence can't keep the keys of workflows unique
 */
export enum WorkflowKeysNotSupportedReason {
  /**
   * It has no `insertWorkflowState()`
   */
  NotImplemented = 'not-implemented',

  /**
   * The transactions it begins for `withOutbox()` have no `insertWorkflowState()`
   */
  NotImplementedInTransaction = 'not-implemented-in-transaction',

  /**
   * Its `saveWorkflowState()` is overridden, such as in a subclass, and `insertWorkflowState()` isn't
   */
  OnlySaveOverridden = 'only-save-overridden'
}

const PROBLEMS: Record<WorkflowKeysNotSupportedReason, string> = {
  [WorkflowKeysNotSupportedReason.NotImplemented]:
    'has no insertWorkflowState()',
  [WorkflowKeysNotSupportedReason.NotImplementedInTransaction]:
    'begins transactions without an insertWorkflowState(), which withOutbox() needs',
  [WorkflowKeysNotSupportedReason.OnlySaveOverridden]:
    'overrides saveWorkflowState() but not insertWorkflowState(), which saves new instances with a key'
}

/**
 * Thrown by `bus.initialize()` when a workflow's `startedBy` has a mapping, and the persistence can't keep the key it
 * resolves unique. `bus.provision()` throws it too, unless it's only the persistence's transactions that can't.
 */
export class WorkflowKeysNotSupported extends Error {
  readonly help: string

  /**
   * @param persistenceName The class name of the bus' persistence, such as `MyPersistence`
   * @param reason Why it can't
   * @param workflowName The workflow that needs it: the name of its class, or the `$name` of its state
   */
  constructor(
    readonly persistenceName: string,
    readonly reason: WorkflowKeysNotSupportedReason,
    readonly workflowName: string
  ) {
    super(
      `Workflow ${workflowName} is started by a key, which needs a persistence that keeps keys unique, but ${persistenceName} ${PROBLEMS[reason]}`
    )
    this.help =
      reason === WorkflowKeysNotSupportedReason.OnlySaveOverridden
        ? `Override insertWorkflowState() wherever saveWorkflowState() is, on the persistence and on the transactions it begins, with the same changes to what's stored. Or leave the mapping out of the startedBy() of ${workflowName}.`
        : `If ${persistenceName} comes from a package, update that. If it's your own, implement insertWorkflowState() both on it and on the transactions it begins. Or leave the mapping out of the startedBy() of ${workflowName}.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
