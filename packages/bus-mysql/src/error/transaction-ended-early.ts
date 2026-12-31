/**
 * Thrown when a statement that a handler ran with `mysqlTransaction(ctx)` ended the transaction before the bus did, such
 * as `create table`, which MySQL commits before. What was written until then is committed or dropped on its own, so the
 * message fails, and nothing more runs in the transaction.
 */
export class TransactionEndedEarly extends Error {
  readonly help =
    "MySQL commits the transaction before statements such as create, alter, drop, truncate and lock tables, and a stored procedure can commit too. Don't run them with mysqlTransaction(ctx): use a connection of your own. What was written before it stays when it was committed, and the retry writes it again."

  /**
   * @param messageName the message being handled, or `undefined` in a `bus.transaction()`
   */
  constructor(readonly messageName?: string) {
    super(
      `A statement ended the transaction of ${messageName ?? 'bus.transaction()'} before the bus did`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
