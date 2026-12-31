import { AggregateState } from './aggregate-state'
import { AggregateStore } from './aggregate-store'
import { DomainEvent } from './domain-event'
import { AnyAggregate } from './repository'
import { Translations } from './translations'

/**
 * How `defineRepository()` saves an aggregate that's changed by plain functions
 */
export interface FunctionRepositoryOptions<
  TState extends AggregateState,
  TEvent extends DomainEvent
> {
  /**
   * What error messages call the aggregate, such as `Order`
   */
  readonly name: string

  /**
   * The queries that load and save it
   */
  readonly store: AggregateStore<TState>

  /**
   * What to publish for each of its events
   */
  readonly publish: Translations<TState, TEvent>
}

/**
 * How `defineRepository()` saves an aggregate that's a class
 */
export interface RepositoryOptions<
  TAggregate extends AnyAggregate
> extends FunctionRepositoryOptions<
  TAggregate['state'],
  TAggregate['events'][number]
> {
  /**
   * The class, which is constructed with the state that was loaded. Have it extend `Aggregate`. One that doesn't can still
   * record an event after it's saved, which is lost without an error.
   */
  readonly aggregate: new (state: TAggregate['state']) => TAggregate
}
