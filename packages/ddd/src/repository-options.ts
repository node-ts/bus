import { AggregateState } from './aggregate-state'
import { AggregateStore } from './aggregate-store'
import { BusContext } from './bus-context'
import { DomainEvent } from './domain-event'
import { AnyAggregate } from './repository'
import { Translations } from './translations'

/**
 * What to publish for each event of an aggregate. A repository whose store takes the context of the bus has to say, and one
 * that saves in a transaction of your own has nowhere to publish to. A store that takes anything, such as
 * `inMemoryStore()`, leaves both open.
 *
 * It's exported because `defineRepository()` names it, and may change in a minor version.
 */
export type PublishOption<
  TState extends AggregateState,
  TEvent extends DomainEvent,
  TTransaction
> = [TTransaction] extends [BusContext]
  ? {
      /**
       * What to publish for each of its events, or `'private'` for one that nobody else should know about
       */
      readonly publish: Translations<TState, TEvent>
    }
  : unknown extends TTransaction
    ? {
        /**
         * What to publish for each of its events. Without it, the repository doesn't take the context of the bus.
         */
        readonly publish?: Translations<TState, TEvent> | undefined
      }
    : {
        /**
         * Only for a store that takes the context of the bus. `busStore()` turns yours into one.
         */
        readonly publish?: undefined
      }

/**
 * How `defineRepository()` saves an aggregate that's changed by plain functions
 */
export type FunctionRepositoryOptions<
  TState extends AggregateState,
  TEvent extends DomainEvent,
  TTransaction
> = {
  /**
   * What error messages call the aggregate, such as `Order`
   */
  readonly name: string

  /**
   * The queries that load and save it
   */
  readonly store: AggregateStore<TState, TTransaction>
} & PublishOption<TState, TEvent, TTransaction>

/**
 * How `defineRepository()` saves an aggregate that's a class
 */
export type RepositoryOptions<
  TAggregate extends AnyAggregate,
  TTransaction
> = FunctionRepositoryOptions<
  TAggregate['state'],
  TAggregate['events'][number],
  TTransaction
> & {
  /**
   * The class, which is constructed with the state that was loaded. Have it extend `Aggregate`. One that doesn't can still
   * record an event after it's saved, which is lost without an error.
   */
  readonly aggregate: new (state: TAggregate['state']) => TAggregate
}
