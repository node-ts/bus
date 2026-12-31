import { PoolClient } from 'pg'
import { PostgresPersistenceTransaction } from './postgres-persistence-transaction'

/**
 * Wraps a client in a transaction to put on a fake handler context in a unit test, so that `postgresTransaction(ctx)`
 * in the handler returns a client that queries it. Only its `query` is used; the bus never begins or commits a test
 * transaction. As on a bus, a statement that begins or ends a transaction is refused, and so is everything after it.
 * @param client a fake client with a `query` function, such as one that records the queries it's given and returns
 * what the handler expects. A real client or pool works too. Begin a transaction on a client yourself to be able to roll
 * back what the handler writes.
 * @returns the transaction, to set as the context's `transaction`
 * @example
 * const queries: unknown[][] = []
 * const ctx = {
 *   ...fakeContext,
 *   transaction: postgresTestTransaction({ query: async (...args: unknown[]) => { queries.push(args) } })
 * }
 * await placeOrderHandler.messageHandler(PlaceOrder({ orderId: '1' }), attributes, ctx)
 */
export const postgresTestTransaction = (client: {
  query: (...args: never[]) => unknown
}): unknown =>
  new PostgresPersistenceTransaction(
    // Nothing else, as a real client that has no transaction open would look like one whose transaction has ended
    {
      query: client.query.bind(client),
      on: () => undefined,
      // So that it's never asked for its status
      readyForQuery: true
    } as unknown as PoolClient,
    undefined,
    {
      getWorkflowState: async () => [],
      saveWorkflowState: async () => undefined,
      insertWorkflowState: async () => undefined,
      storeOutgoingMessages: async () => [],
      recordIncomingMessage: async (endpoint, messageId) => ({
        endpoint,
        messageId,
        processedAt: ''
      }),
      removeIncomingMessage: async () => false
    }
  )
