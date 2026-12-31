/**
 * Thrown when a statement that a handler ran with `postgresTransaction(ctx)` ended the transaction before the bus did, in a
 * way that couldn't be refused before it ran. What was written until then may be committed on its own, so the message
 * fails, even if a handler catches this, and nothing more runs in the transaction.
 */
export class TransactionEndedEarly extends Error {
  readonly help =
    'Look for a commit or rollback in what the handler runs with postgresTransaction(ctx), such as after a string or function body in the same query, and take it out. Use a connection of your own for work that has to commit by itself. What was committed stays, and the retry writes it again. See https://node-ts.github.io/bus/guide/outbox-orms#a-transaction-of-its-own'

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
