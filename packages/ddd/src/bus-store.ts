import { AggregateState } from './aggregate-state'
import { AggregateStore } from './aggregate-store'
import { BusContext } from './bus-context'

/**
 * Has a store run its queries in the transaction of the bus, so that one written for the transaction of a driver or an ORM
 * does for a repository that publishes too.
 *
 * Don't pass `postgresTransaction(ctx)` to a repository without `publish` instead. The aggregate would be saved, but its
 * events never published, and a change that failed and was caught wouldn't be tried again.
 * @param store the store
 * @param transactionOf gets what the store needs from the context, such as `postgresTransaction` or `mongoSession`
 * @returns a store that takes the context
 * @example
 * const orders = orderRepository(busStore(orderStore, postgresTransaction))
 */
export const busStore = <TState extends AggregateState, TTransaction>(
  store: AggregateStore<TState, TTransaction>,
  transactionOf: (ctx: BusContext) => TTransaction
): AggregateStore<TState, BusContext> => ({
  load: async (ctx, id) => store.load(transactionOf(ctx), id),
  insert: async (ctx, state, version) =>
    store.insert(transactionOf(ctx), state, version),
  update: async (ctx, state, version) =>
    store.update(transactionOf(ctx), state, version)
})
