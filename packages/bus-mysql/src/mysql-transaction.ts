import {
  HandlerContext,
  TransactionNotActive,
  TransactionNotActiveReason
} from '@node-ts/bus-core'
import {
  MysqlPersistenceTransaction,
  MysqlTransactionClient
} from './mysql-persistence-transaction'
import { MYSQL_PERSISTENCE_NAME } from './mysql-sql'

export { MysqlTransactionClient } from './mysql-persistence-transaction'

/**
 * Gets the client of the transaction a handler's message is handled in, so the handler can write its own data in the same
 * transaction as the workflow state and the messages it sends. They're all committed once every handler of the message
 * resolves, or rolled back if any fails.
 *
 * It has the `query` and `execute` of a connection of `mysql2/promise`. The transaction is read committed, so a statement
 * sees what others have committed by then. The handlers of a message share it, so their statements run one after another,
 * and only use savepoints if the message has one handler.
 *
 * `begin`, `commit` and `rollback` throw `TransactionStatementRefused`, and so does an ORM's own `transaction()` that runs
 * them. A statement that MySQL commits before, such as `create table`, fails the message with `TransactionEndedEarly`.
 * Don't keep the client: it throws `TransactionNotActive` once the bus has ended the transaction.
 *
 * A statement that fails, such as an insert with a key that exists, only undoes itself, so the handler can catch its error
 * and go on. After a deadlock, the database has rolled the whole transaction back. The message then fails with
 * `TransactionRolledBack`, even if the error is caught, and is retried.
 * @param context the context passed to a handler, workflow handler, handler middleware or `bus.transaction()`
 * @returns the client the transaction runs on, with only `query` and `execute`
 * @throws TransactionNotActive if the context has no transaction, such as on a bus that isn't configured with
 * `withOutbox()`, has another persistence's, or the transaction has ended. In a unit test, put
 * `mysqlTestTransaction(client)` on the fake context.
 * @example
 * const placeOrderHandler = handlerFor(PlaceOrder, async (message, _attributes, ctx) => {
 *   await mysqlTransaction(ctx).execute('insert into orders (id) values (?)', [message.orderId])
 *   await ctx.publish(OrderPlaced({ orderId: message.orderId }))
 * })
 */
export const mysqlTransaction = (
  context: Pick<HandlerContext, 'transaction'>
): MysqlTransactionClient => {
  const { transaction } = context
  if (!(transaction instanceof MysqlPersistenceTransaction)) {
    throw new TransactionNotActive(
      'mysqlTransaction(ctx)',
      MYSQL_PERSISTENCE_NAME,
      transaction === undefined
        ? TransactionNotActiveReason.NoTransaction
        : TransactionNotActiveReason.OtherPersistence
    )
  }
  return transaction.client
}
