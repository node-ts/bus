import { AggregateState } from './aggregate-state'
import { AggregateStore } from './aggregate-store'
import { BusContext } from './bus-context'

/**
 * Has a store run its queries in the transaction of the bus, so that one written for the transaction of a driver or an ORM
 * does for a repository that publishes too
 * @param store the store
 * @param transactionOf gets what the store needs from the context, such as `postgresTransaction` or `mongoSession`
 * @returns a store that takes the context
 * @example
 * const orders = orderRepository(contextStore(orderStore, postgresTransaction))
 */
export const contextStore = <TState extends AggregateState, TTransaction>(
  store: AggregateStore<TState, TTransaction>,
  transactionOf: (ctx: BusContext) => TTransaction
): AggregateStore<TState, BusContext> => ({
  load: async (ctx, id) => store.load(transactionOf(ctx), id),
  insert: async (ctx, state, version) =>
    store.insert(transactionOf(ctx), state, version),
  update: async (ctx, state, version) =>
    store.update(transactionOf(ctx), state, version)
})
