/**
 * Marks the `WorkflowState` class, and so every class that extends it. It's in the global registry so that a state class
 * from another copy of this package is recognized too, which isn't an `instanceof` this one's. Class names can't tell:
 * a minifier removes them, or gives several classes the same one.
 */
export const WORKFLOW_STATE = Symbol.for('@node-ts/bus-core:workflow-state')

/**
 * Whether the class of a message type is a workflow state, which is stored rather than sent. Internal: it isn't
 * exported from the package.
 */
export const isWorkflowStateClass = (
  messageTypeClass: (new (...args: any[]) => object) | undefined
): boolean => !!messageTypeClass && WORKFLOW_STATE in messageTypeClass
