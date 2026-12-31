/**
 * Thrown by a repository when its context has no transaction. The aggregate could then be saved without its events being
 * published, or the other way round, so nothing was done.
 */
export class TransactionMissing extends Error {
  readonly help =
    'In a handler, configure the bus with withOutbox() and a persistence that supports it. Elsewhere, use the context that bus.transaction() gives, not the bus itself. In a unit test, use `handlerContext({ transaction: {} })`. In a context of your own, `transaction` has to be an object, so wrap one that is a function, as that of Knex is: `{ transaction: { trx } }`.'

  /**
   * @param aggregateName the repository's name for the aggregate
   */
  constructor(readonly aggregateName: string) {
    super(`${aggregateName} can't be saved without a transaction`)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
