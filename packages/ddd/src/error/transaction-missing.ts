/**
 * Thrown by a repository when it's given no transaction, or a pool, so nothing was done. The aggregate could otherwise be
 * saved without its events or the rest of the work, or the other way round. A store of your own can throw it too, when it's
 * given something that has no transaction open.
 */
export class TransactionMissing extends Error {
  readonly help: string

  /**
   * @param aggregateName the repository's name for the aggregate
   * @param isPublishing whether the repository has `publish`, and so takes the context of a bus
   * @default false
   */
  constructor(
    readonly aggregateName: string,
    isPublishing = false
  ) {
    super(`${aggregateName} can't be saved without a transaction`)
    this.help = isPublishing
      ? 'This repository has `publish`, so it takes the context of a bus with withOutbox() and a persistence that supports it: that of a handler or of bus.transaction(), and not the bus itself. In a unit test, use `handlerContext({ transaction: {} })`. To save in a transaction of your own, without a bus, leave out `publish`.'
      : 'Pass what your driver or ORM runs the queries of a transaction on, such as the client of `pg` after `begin`, or the `tx` that a transaction() gives its callback. A pool or the ORM itself would save it outside your transaction. In a test with inMemoryStore(), `{}` will do.'
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
