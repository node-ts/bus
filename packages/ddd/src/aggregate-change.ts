import { DomainEvent } from './domain-event'

/**
 * What a change to an aggregate results in: its new state, and what happened. An `Aggregate` is one, and so is what a
 * plain function returns.
 */
export interface AggregateChange<TState, TEvent extends DomainEvent> {
  /**
   * All of the aggregate's state after the change
   */
  readonly state: TState

  /**
   * What happened, in order. Empty if nothing did.
   */
  readonly events: readonly TEvent[]
}
