/**
 * Thrown by the `query` of `postgresTransaction(ctx)` for a statement that would begin or end the transaction, such as
 * `begin` or `commit`. The bus does that itself. Postgres would commit what the handler had written so far, so a
 * failure after it couldn't be rolled back, and nothing would show it.
 */
export class TransactionOwnedByBus extends Error {
  readonly help: string

  /**
   * @param statement the statement that was refused, such as `commit`
   */
  constructor(readonly statement: string) {
    super(
      `postgresTransaction(ctx) can't run "${statement}", since the bus begins the transaction, and commits it once every handler of the message resolves`
    )
    this.help = `Leave out "${statement}": what runs through postgresTransaction(ctx) is in a transaction already. If an ORM or query builder ran it, don't call its own transaction() in a handler or bus.transaction(). See https://node-ts.github.io/bus/guide/outbox-orms.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
