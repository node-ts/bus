/**
 * Thrown when the workflows of a bus are initialized a second time
 */
export class WorkflowAlreadyInitialized extends Error {
  constructor() {
    super(
      `Attempted to initialize workflow registry after it has already been initialized`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
