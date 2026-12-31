import { BusSender } from '../handler'

/**
 * Passed to the work given to `bus.transaction()`. Messages sent or published from it are stored in the transaction
 * and sent once it's committed, and dropped if the work throws. To save your own data in the same transaction, read
 * the persistence's transaction from it with the persistence's accessor, such as `postgresTransaction(ctx)` from
 * `@node-ts/bus-postgres`.
 *
 * If the transport refuses one of its messages, the call that sent it doesn't reject. `bus.transaction()` does, with the
 * transport's error, once the work has finished.
 *
 * It's an interface so code that takes it can be unit tested with a plain object.
 * @example
 * await bus.transaction(async ctx => {
 *   await postgresTransaction(ctx).query('insert into orders (id) values ($1)', [orderId])
 *   await ctx.publish(new OrderPlaced(orderId))
 * })
 */
export interface TransactionContext extends BusSender {
  /**
   * The persistence's transaction. It's `unknown` because each persistence has its own kind: read it with the
   * persistence's accessor, such as `postgresTransaction(ctx)`, which checks it's active.
   */
  readonly transaction: unknown

  /**
   * Has the transaction rolled back once the work finishes, even if the work resolves, so that nothing it saved or sent is
   * kept. `bus.transaction()` then rejects with `TransactionRolledBack`. In a handler, that's the message's transaction, so
   * the message fails, and is retried by the recoverability policy.
   *
   * To roll back, the work usually throws. Use this in code that throws because part of its work is missing, such as a
   * library, so that a caller who catches the error can't commit the rest. The work keeps running, and what it throws is
   * what `bus.transaction()` rejects with.
   *
   * It's always there on a bus. It's only optional so that a context of your own still compiles.
   * @param cause why, which becomes the `cause` of the `TransactionRolledBack`
   * @throws TransactionNotActive if the transaction is being committed, or has been
   * @example
   * const saveInvoice = async (ctx: TransactionContext, invoice: Invoice): Promise<void> => {
   *   try {
   *     await insertInvoice(ctx, invoice)
   *     await insertLines(ctx, invoice.lines)
   *   } catch (error) {
   *     // Without its lines, the invoice mustn't be kept, whatever the caller does with the error
   *     await ctx.failTransaction?.(error)
   *     throw error
   *   }
   * }
   */
  failTransaction?(cause?: unknown): Promise<void>
}
