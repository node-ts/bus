import { closeAggregate } from './aggregate'
import { AggregateState } from './aggregate-state'
import { DomainEvent } from './domain-event'
import {
  AggregateAlreadyExists,
  AggregateChangedConcurrently,
  AggregateIdChanged,
  AggregateNotFound,
  ChangeNotSynchronous,
  EventNotTranslated,
  TransactionMissing
} from './error'
import { IntegrationEvent } from './integration-event'
import { AnyAggregate, FunctionRepository, Repository } from './repository'
import {
  FunctionRepositoryOptions,
  RepositoryOptions
} from './repository-options'
import { UnitOfWork } from './unit-of-work'

/**
 * The version a new aggregate is saved as
 */
const FIRST_VERSION = 1

const isPromise = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown> | undefined)?.then === 'function'

/**
 * Defines how one kind of aggregate is saved, and which of its events other services are told about. The repository
 * saves an aggregate and publishes its events in one transaction, so that neither is kept without the other.
 *
 * It holds nothing about the aggregates, so one repository can serve every handler and route of an application.
 * @param options its name, its class, the queries that save it, and what to publish for each event
 * @returns a repository with `add()` and `change()`
 * @example
 * export const orders = defineRepository<Order>({
 *   name: 'Order',
 *   aggregate: Order,
 *   store: orderStore,
 *   publish: {
 *     OrderPlaced: ({ total }, { id }) => messages.OrderPlaced({ orderId: id, total }),
 *     OrderCancelled: (_event, { id }) => messages.OrderCancelled({ orderId: id }),
 *     NoteChanged: 'private'
 *   }
 * })
 *
 * // In a handler
 * await orders.change(ctx, orderId, order => order.cancel(reason))
 */
export function defineRepository<TAggregate extends AnyAggregate>(
  options: RepositoryOptions<TAggregate>
): Repository<TAggregate>
/**
 * Defines how one kind of aggregate is saved that's changed by plain functions, rather than by the methods of a class
 * @param options its name, the queries that save it, and what to publish for each event
 * @returns a repository with `add()` and `change()`, which takes a function that returns the new state and the events
 * @example
 * export const orders = defineRepository<OrderState, OrderEvent>({ name: 'Order', store: orderStore, publish })
 */
export function defineRepository<
  TState extends AggregateState,
  TEvent extends DomainEvent
>(
  options: FunctionRepositoryOptions<TState, TEvent>
): FunctionRepository<TState, TEvent>
export function defineRepository({
  name,
  store,
  publish,
  aggregate: AggregateClass
}: FunctionRepositoryOptions<AggregateState, DomainEvent> &
  Partial<RepositoryOptions<AnyAggregate>>): Repository<AnyAggregate> &
  FunctionRepository<AggregateState, DomainEvent> {
  // Not read from the object, which also has members such as `constructor`
  const translations = new Map(Object.entries(publish))
  const lastInTransaction = new WeakMap<object, Promise<unknown>>()

  /**
   * Runs work once whatever else the repository does in the transaction has ended. The handlers of a message share a
   * transaction and run at once, so two that change one aggregate would otherwise always be in each other's way.
   */
  const inTurn = async <TResult>(
    { transaction }: UnitOfWork,
    work: () => Promise<TResult>
  ): Promise<TResult> => {
    // The bus itself has a transaction() method, so the compiler accepts it as a context
    if (typeof transaction !== 'object' || transaction === null) {
      throw new TransactionMissing(name)
    }
    const last = lastInTransaction.get(transaction) ?? Promise.resolve()
    const turn = last.then(work, work)
    lastInTransaction.set(transaction, turn)
    return turn
  }

  const translate = ({ state, events }: AnyAggregate): IntegrationEvent[] =>
    events.flatMap(event => {
      const translation = translations.get(event.type)
      if (!translation) {
        throw new EventNotTranslated(name, event.type)
      }
      return translation === 'private' ? [] : [translation(event, state)]
    })

  /**
   * Saves an aggregate and publishes its events. Everything that can be wrong with the events is found before it's saved.
   * @param save saves the state, and throws if it couldn't
   */
  const saveAndPublish = async (
    ctx: UnitOfWork,
    aggregate: AnyAggregate,
    save: (state: AggregateState) => Promise<void>
  ): Promise<void> => {
    closeAggregate(aggregate)
    const { state } = aggregate
    const messages = translate(aggregate)
    await save(state)
    for (const message of messages) {
      await ctx.publish(message)
    }
  }

  /**
   * Has the message retried if a change that the aggregate allowed can't be kept, even if the handler catches the error
   */
  const keepOrReturnMessage = async <TResult>(
    ctx: UnitOfWork,
    work: () => Promise<TResult>
  ): Promise<TResult> => {
    try {
      return await work()
    } catch (error) {
      // Someone who creates an aggregate twice may well expect this, and lose nothing
      if (!(error instanceof AggregateAlreadyExists)) {
        // The error says more than why the message couldn't be returned, such as because it's no longer being handled
        await ctx.returnMessage?.().catch(() => undefined)
      }
      throw error
    }
  }

  return {
    add: async (ctx: UnitOfWork, created: AnyAggregate) =>
      inTurn(ctx, async () =>
        keepOrReturnMessage(ctx, async () =>
          saveAndPublish(ctx, created, async state => {
            if (!(await store.insert(ctx, state, FIRST_VERSION))) {
              throw new AggregateAlreadyExists(name, state.id)
            }
          })
        )
      ),

    change: async (
      ctx: UnitOfWork,
      id: AggregateState['id'],
      change: (aggregate: any) => unknown
    ) =>
      inTurn(ctx, async () => {
        const loaded = await store.load(ctx, id)
        if (!loaded) {
          throw new AggregateNotFound(name, id)
        }
        const { state, version } = loaded
        // Read now, in case the function changes the state in place
        const { id: loadedId } = state
        const aggregate = AggregateClass ? new AggregateClass(state) : undefined
        const result = change(aggregate ?? state)

        return keepOrReturnMessage(ctx, async () => {
          if (isPromise(result)) {
            if (aggregate) {
              closeAggregate(aggregate)
            }
            // What it throws from now on is because of this error, and nobody waits for it
            result.then(undefined, () => undefined)
            throw new ChangeNotSynchronous(name)
          }
          const changed = aggregate ?? (result as AnyAggregate)
          await saveAndPublish(ctx, changed, async newState => {
            if (newState.id !== loadedId) {
              throw new AggregateIdChanged(name)
            }
            const versions = { from: version, to: version + 1 }
            if (!(await store.update(ctx, newState, versions))) {
              throw new AggregateChangedConcurrently(name, id)
            }
          })
          return changed.state
        })
      })
  }
}
