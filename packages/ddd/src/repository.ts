import { AggregateChange } from './aggregate-change'
import { AggregateState } from './aggregate-state'
import { DomainEvent } from './domain-event'

/**
 * Any aggregate, whatever its state and events
 */
export type AnyAggregate = AggregateChange<AggregateState, DomainEvent>

/**
 * Saves aggregates that are classes. `defineRepository()` makes one.
 *
 * `TTransaction` is what it saves them in: a transaction of your own, such as the client of `pg`, or `BusContext` for one
 * that publishes their events.
 */
export interface Repository<TAggregate extends AnyAggregate, TTransaction> {
  /**
   * Saves a new aggregate, and publishes its events if the repository has `publish`
   * @param transaction your transaction, or the context of the bus: that of a handler or of `bus.transaction()`
   * @returns the state that was saved, and the events that the aggregate recorded
   * @throws AggregateAlreadyExists if there's one with its id already
   * @throws EventNotTranslated if the `publish` map lacks one of its events. Nothing is saved then.
   * @throws TranslationNotAMessage if a function in it returned something else. Nothing is saved then.
   * @throws StoreResultInvalid if the store returned something it shouldn't
   * @throws TransactionMissing if there's no transaction, or it's a pool of `pg`
   * @throws PublishMissing if it's given the context of a bus, and the repository has no `publish`
   * @throws FailTransactionMissing if the context can't have the transaction rolled back when an error was caught
   */
  add(
    transaction: TTransaction,
    aggregate: TAggregate
  ): Promise<AggregateChange<TAggregate['state'], TAggregate['events'][number]>>

  /**
   * Loads an aggregate, changes it, saves it if nobody else did in the meantime, and publishes its events if the repository
   * has `publish`. Calls in one transaction are run one after the other, so each sees what the last one saved.
   *
   * If the change records no event and leaves the state as it was, nothing is written, and the version stays. So a request
   * that's repeated doesn't conflict with others. A state that isn't only plain objects, arrays, dates and values is always
   * saved, since a change inside something else could be missed.
   *
   * Don't call it from the repository's own store, or from outgoing middleware: it would wait for itself for good.
   *
   * **In a transaction of your own**, let any error out of it, so that it's rolled back. Never pass a pool, or an ORM
   * itself: the aggregate is saved outside your transaction, and calls that share one wait for each other.
   *
   * **On the bus**, if a change can't be kept, the message is retried, or `bus.transaction()` rejects, even if the error is
   * caught. Only `AggregateNotFound` and what `change` throws can be caught, and the rest of the work kept.
   * @param transaction your transaction, or the context of the bus: that of a handler or of `bus.transaction()`
   * @param change calls the methods of the aggregate. It can't be async: fetch what it needs first.
   * @returns the state that was saved, and the events that the change recorded. Without the bus, only act on those once the
   * transaction is committed, or save them in it.
   * @throws AggregateNotFound if there's none with this id
   * @throws AggregateChangedConcurrently if someone else saved it since it was loaded
   * @throws EventNotTranslated if the `publish` map lacks one of its events. Nothing is saved then.
   * @throws TranslationNotAMessage if a function in it returned something else. Nothing is saved then.
   * @throws StoreResultInvalid if the store returned something it shouldn't
   * @throws ChangeNotSynchronous if `change` returns a promise. Nothing is saved then.
   * @throws AggregateIdChanged if the change gave it another id. Nothing is saved then.
   * @throws TransactionMissing if there's no transaction, or it's a pool of `pg`
   * @throws PublishMissing if it's given the context of a bus, and the repository has no `publish`
   * @throws FailTransactionMissing if the context can't have the transaction rolled back when an error was caught
   * @throws whatever `change` throws, such as when a rule doesn't allow it. Nothing is saved then.
   * @example
   * const { state, events } = await orders.change(client, orderId, order => order.cancel({ reason }))
   */
  change(
    transaction: TTransaction,
    id: TAggregate['state']['id'],
    // Not only `void`, which would accept an async function
    change: (aggregate: TAggregate) => void | undefined
  ): Promise<AggregateChange<TAggregate['state'], TAggregate['events'][number]>>
}

/**
 * Saves aggregates that are plain data changed by functions. `defineRepository()` makes one when it's given no class.
 */
export interface FunctionRepository<
  TState extends AggregateState,
  TEvent extends DomainEvent,
  TTransaction
> {
  /**
   * Saves a new aggregate, and publishes its events if the repository has `publish`
   * @param transaction your transaction, or the context of the bus
   * @param created what the function that creates it returned
   * @returns the state that was saved, and its events
   * @throws the same as `Repository.add()`
   * @example
   * await orders.add(client, placeOrder({ id: orderId, lines }))
   */
  add(
    transaction: TTransaction,
    created: AggregateChange<TState, TEvent>
  ): Promise<AggregateChange<TState, TEvent>>

  /**
   * Loads an aggregate, changes it, saves it if nobody else did in the meantime, and publishes its events if the repository
   * has `publish`. Like `Repository.change()`, it writes nothing if there's no event and the state is as it was.
   * @param transaction your transaction, or the context of the bus
   * @param change returns the new state and what happened. It can't be async: fetch what it needs first.
   * @returns the state that was saved, and the events
   * @throws ChangeResultInvalid if `change` returned something else. Nothing is saved then.
   * @throws the same as `Repository.change()`
   * @example
   * await orders.change(client, orderId, order => cancelOrder(order, { reason }))
   */
  change(
    transaction: TTransaction,
    id: TState['id'],
    change: (state: TState) => AggregateChange<TState, TEvent>
  ): Promise<AggregateChange<TState, TEvent>>
}
