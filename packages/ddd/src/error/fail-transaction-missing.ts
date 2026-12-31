/**
 * Thrown by a repository when its context can't have the transaction rolled back, as in `bus.transaction()` of a
 * `@node-ts/bus-core` from before it had `failTransaction()`. An aggregate could then be saved without its events, if one
 * couldn't be published and the error was caught. So nothing was done.
 */
export class FailTransactionMissing extends Error {
  readonly help =
    'Upgrade @node-ts/bus-core to its latest version, whose bus.transaction() gives a context with failTransaction(). A context of your own, such as a fake in a test, needs a failTransaction() or a returnMessage() too.'

  /**
   * @param aggregateName the repository's name for the aggregate
   */
  constructor(readonly aggregateName: string) {
    super(
      `${aggregateName} can't be saved in this transaction, because its context has no failTransaction()`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
