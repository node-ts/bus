/**
 * Thrown by a check of `storeChecks()` when the store doesn't do what it should
 */
export class StoreCheckFailed extends Error {
  /**
   * @param check what the store should do
   * @param help what to look for
   */
  constructor(
    readonly check: string,
    readonly help: string
  ) {
    // Test runners show the message, and not always the other properties
    super(`The store should ${check}. ${help}`)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
