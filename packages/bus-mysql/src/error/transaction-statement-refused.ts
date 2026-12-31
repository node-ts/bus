/**
 * Thrown by the client of `mysqlTransaction(ctx)` instead of running a statement that would begin or end the transaction.
 * Only the bus does that, so that what handlers write and the messages they send are committed together. The message
 * fails even if a handler catches this, since it may have meant to undo what it wrote.
 */
export class TransactionStatementRefused extends Error {
  readonly help =
    "Don't run begin, start transaction, commit or rollback with mysqlTransaction(ctx), or an ORM's own transaction() that does. The bus commits once every handler of the message resolves, and rolls back if one throws. Savepoints work, if the message has one handler."

  /**
   * @param statement the command that was refused, such as `commit`
   */
  constructor(readonly statement: string) {
    super(
      `"${statement}" was refused, since only the bus begins and ends the transaction of a message or bus.transaction()`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
