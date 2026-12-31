/**
 * Thrown by a repository with `publish` when its context can't have the transaction rolled back, as in `bus.transaction()` of a
 * `@node-ts/bus-core` from before it had `failTransaction()`. An aggregate could then be saved without its events, if one
 * couldn't be published and the error was caught. So nothing was done.
 */
export class FailTransactionMissing extends Error {
  readonly help =
    'To save without a bus, leave out `publish` and pass your own transaction instead of a context. On @node-ts/bus, use a version of @node-ts/bus-core whose bus.transaction() gives a context with failTransaction(). A context that you made, such as a fake in a test, needs a failTransaction() or a returnMessage().'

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
