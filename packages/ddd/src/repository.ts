import { AggregateChange } from './aggregate-change'
import { AggregateState } from './aggregate-state'
import { DomainEvent } from './domain-event'
import { UnitOfWork } from './unit-of-work'

/**
 * Any aggregate, whatever its state and events
 */
export type AnyAggregate = AggregateChange<AggregateState, DomainEvent>

/**
 * Saves aggregates that are classes, and publishes their events in the same transaction. `defineRepository()` makes one.
 */
export interface Repository<TAggregate extends AnyAggregate> {
  /**
   * Saves a new aggregate, and publishes its events
   * @param ctx the context of a handler or of `bus.transaction()`
   * @throws AggregateAlreadyExists if there's one with its id already
   * @throws EventNotTranslated if the `publish` map lacks one of its events. Nothing is saved then.
   * @throws TranslationNotAMessage if a function in it returned something else. Nothing is saved then.
   * @throws StoreResultInvalid if the store returned something it shouldn't
   * @throws TransactionMissing if the context has no transaction
   * @throws FailTransactionMissing if the bus is too old to roll back a transaction whose error was caught
   */
  add(ctx: UnitOfWork, aggregate: TAggregate): Promise<void>

  /**
   * Loads an aggregate, changes it, saves it if nobody else did in the meantime, and publishes its events. Calls in one
   * transaction are run one after the other, so each sees what the last one saved.
   * @param ctx the context of a handler or of `bus.transaction()`
   *
   * Don't call it from the repository's own store, or from outgoing middleware: it would wait for itself for good.
   *
   * If a change can't be kept, the message is retried, or `bus.transaction()` rejects, even if the error is caught. Only
   * `AggregateNotFound` and what `change` throws can be caught, and the rest of the work kept.
   * @param change calls the methods of the aggregate. It can't be async: fetch what it needs first.
   * @returns the state that was saved
   * @throws AggregateNotFound if there's none with this id
   * @throws AggregateChangedConcurrently if someone else saved it since it was loaded
   * @throws EventNotTranslated if the `publish` map lacks one of its events. Nothing is saved then.
   * @throws TranslationNotAMessage if a function in it returned something else. Nothing is saved then.
   * @throws StoreResultInvalid if the store returned something it shouldn't
   * @throws ChangeNotSynchronous if `change` returns a promise. Nothing is saved then.
   * @throws AggregateIdChanged if the change gave it another id. Nothing is saved then.
   * @throws TransactionMissing if the context has no transaction
   * @throws FailTransactionMissing if the bus is too old to roll back a transaction whose error was caught
   * @throws whatever `change` throws, such as when a rule doesn't allow it. Nothing is saved then.
   * @example
   * await orders.change(ctx, orderId, order => order.cancel(reason))
   */
  change(
    ctx: UnitOfWork,
    id: TAggregate['state']['id'],
    // Not only `void`, which would accept an async function
    change: (aggregate: TAggregate) => void | undefined
  ): Promise<TAggregate['state']>
}

/**
 * Saves aggregates that are plain data changed by functions, and publishes their events in the same transaction.
 * `defineRepository()` makes one when it's given no class.
 */
export interface FunctionRepository<
  TState extends AggregateState,
  TEvent extends DomainEvent
> {
  /**
   * Saves a new aggregate, and publishes its events
   * @param created what the function that creates it returned
   * @throws the same as `Repository.add()`
   * @example
   * await orders.add(ctx, placeOrder(orderId, lines))
   */
  add(ctx: UnitOfWork, created: AggregateChange<TState, TEvent>): Promise<void>

  /**
   * Loads an aggregate, changes it, saves it if nobody else did in the meantime, and publishes its events
   * @param change returns the new state and what happened. It can't be async: fetch what it needs first.
   * @returns the state that was saved
   * @throws ChangeResultInvalid if `change` returned something else. Nothing is saved then.
   * @throws the same as `Repository.change()`
   * @example
   * await orders.change(ctx, orderId, order => cancelOrder(order, reason))
   */
  change(
    ctx: UnitOfWork,
    id: TState['id'],
    change: (state: TState) => AggregateChange<TState, TEvent>
  ): Promise<TState>
}
