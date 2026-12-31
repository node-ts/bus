import { AggregateState } from './aggregate-state'
import { AggregateStore, StoredAggregate } from './aggregate-store'

/**
 * Creates a store that keeps aggregates in memory, to test your code without a database, or to try things out. It checks
 * versions as a database does, but it can't roll back: what was saved stays, even if something fails afterwards. It takes
 * any object as its transaction, such as `{}`.
 * @param states the aggregates that it starts with, at version 1
 * @returns the store
 * @example
 * const orders = orderRepository(inMemoryStore(Order.place({ id: 'order-1', lines }).state))
 */
export const inMemoryStore = <TState extends AggregateState>(
  ...states: TState[]
): AggregateStore<TState, unknown> => {
  const saved = new Map<TState['id'], StoredAggregate<TState>>(
    // Copies, as a database makes, so that nobody can change what's saved
    states.map(state => [state.id, structuredClone({ state, version: 1 })])
  )
  return {
    load: async (_transaction, id) => structuredClone(saved.get(id)),
    insert: async (_transaction, state, version) => {
      if (saved.has(state.id)) {
        return false
      }
      saved.set(state.id, structuredClone({ state, version }))
      return true
    },
    update: async (_transaction, state, { from, to }) => {
      if (saved.get(state.id)?.version !== from) {
        return false
      }
      saved.set(state.id, structuredClone({ state, version: to }))
      return true
    }
  }
}
