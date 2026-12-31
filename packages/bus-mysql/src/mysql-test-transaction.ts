import {
  MysqlPersistenceTransaction,
  TransactionConnection
} from './mysql-persistence-transaction'

/**
 * Wraps a client in a transaction to put on a fake handler context in a unit test, so that `mysqlTransaction(ctx)` in the
 * handler returns a client that queries it. Only what's given is used; the bus never commits a test transaction.
 * @param client a fake client with the `query` or `execute` function that the handler calls, such as one that records the
 * statements it's given and returns what the handler expects: a list of the rows and fields, as `mysql2/promise` does
 * @returns the transaction, to set as the context's `transaction`
 * @example
 * const statements: unknown[][] = []
 * const ctx = {
 *   ...fakeContext,
 *   transaction: mysqlTestTransaction({
 *     execute: async (...args: unknown[]) => { statements.push(args); return [[], []] }
 *   })
 * }
 * await placeOrderHandler.messageHandler(PlaceOrder({ orderId: '1' }), attributes, ctx)
 */
export const mysqlTestTransaction = (client: {
  query?: (...args: never[]) => unknown
  execute?: (...args: never[]) => unknown
}): unknown =>
  new MysqlPersistenceTransaction(
    client as unknown as TransactionConnection,
    undefined,
    {
      getWorkflowState: async () => [],
      saveWorkflowState: async () => undefined,
      insertWorkflowState: async () => undefined,
      storeOutgoingMessages: async () => [],
      recordIncomingMessage: async () => ({
        messageId: '',
        idHash: '',
        token: ''
      }),
      removeIncomingMessage: async () => false,
      isOpen: async () => true,
      setSavepoint: async () => undefined,
      releaseSavepoint: async () => true
    }
  )
