import { closeAggregate } from './aggregate'
import { AggregateChange } from './aggregate-change'
import { AggregateState } from './aggregate-state'
import { AggregateStore, StoredAggregate } from './aggregate-store'
import { BusContext } from './bus-context'
import { DomainEvent } from './domain-event'
import {
  AggregateAlreadyExists,
  AggregateChangedConcurrently,
  AggregateIdChanged,
  AggregateNotFound,
  ChangeNotSynchronous,
  ChangeResultInvalid,
  EventNotTranslated,
  FailTransactionMissing,
  PublishMissing,
  StoreResultInvalid,
  TransactionMissing,
  TranslationNotAMessage
} from './error'
import { IntegrationEvent } from './integration-event'
import { AnyAggregate, FunctionRepository, Repository } from './repository'
import {
  FunctionRepositoryOptions,
  RepositoryOptions
} from './repository-options'
import { contentsOf, isUnchanged } from './state-contents'
import { Translate } from './translations'

/**
 * What the implementation takes, once the compiler has checked the options against the aggregate
 */
interface AnyRepositoryOptions {
  readonly name: string
  readonly store: AggregateStore<AggregateState, unknown>
  readonly publish?: unknown
  readonly aggregate?: (new (state: AggregateState) => AnyAggregate) | undefined
}

/**
 * The version a new aggregate is saved as
 */
const FIRST_VERSION = 1

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null

const isPromise = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown> | undefined)?.then === 'function'

/**
 * Whether something is the context of a bus, or the bus itself, rather than the transaction of a driver
 */
const canPublish = (value: unknown): value is BusContext =>
  typeof (value as BusContext | null | undefined)?.publish === 'function'

/**
 * Whether something is a pool of `pg`, which has these counts in every version, and its clients don't. Each query on a pool
 * can run on another connection, so it's never a transaction.
 */
const isPool = (value: unknown): boolean => {
  const pool = value as Partial<Record<string, unknown>> | null | undefined
  return [pool?.totalCount, pool?.idleCount, pool?.waitingCount].every(
    count => typeof count === 'number'
  )
}

/**
 * Defines how one kind of aggregate is saved. This is for one that's changed by plain functions, rather than by the methods of
 * a class.
 * @param options its name, the queries that save it, and what to publish for each event
 * @returns a repository with `add()` and `change()`, which takes a function that returns the new state and the events
 * @example
 * export const orders = defineRepository<OrderState, OrderEvent, PoolClient>({ name: 'Order', store: orderStore })
 */
export function defineRepository<
  TState extends AggregateState,
  TEvent extends DomainEvent,
  TTransaction
>(
  options: FunctionRepositoryOptions<TState, TEvent, TTransaction> & {
    // With this, and the overload for classes as the last, the compiler explains that one when the options are wrong
    readonly aggregate?: undefined
  }
): FunctionRepository<TState, TEvent, TTransaction>
/**
 * Defines how one kind of aggregate is saved. The repository loads one, has you change it, and saves it if nobody else did in
 * the meantime. It does so in a transaction that you opened with your own driver or ORM, and gives you the events that the
 * aggregate recorded.
 *
 * With `publish`, it takes the context of `@node-ts/bus` instead, and publishes the events in the transaction of that, so that
 * neither the aggregate nor its events are kept without the other.
 *
 * Define one for each kind of aggregate, and share it: it serves all of an application. Calls to one repository in a
 * transaction wait for each other, but those to two repositories don't, so two for the same aggregate would be in each
 * other's way.
 * @param options its name, its class, the queries that save it, and what to publish for each event
 * @returns a repository with `add()` and `change()`
 * @example
 * export const orders = defineRepository({ name: 'Order', aggregate: Order, store: orderStore })
 *
 * await db.transaction(async tx => {
 *   await orders.change(tx, orderId, order => order.cancel({ reason }))
 * })
 * @example
 * // With the bus
 * export const orders = defineRepository({
 *   name: 'Order',
 *   aggregate: Order,
 *   store: busStore(orderStore, postgresTransaction),
 *   publish: {
 *     OrderPlaced: ({ total }, { id }) => messages.OrderPlaced({ orderId: id, total }),
 *     OrderCancelled: (_event, { id }) => messages.OrderCancelled({ orderId: id }),
 *     NoteChanged: 'private'
 *   }
 * })
 *
 * // In a handler
 * await orders.change(ctx, orderId, order => order.cancel({ reason }))
 */
export function defineRepository<TAggregate extends AnyAggregate, TTransaction>(
  options: RepositoryOptions<TAggregate, TTransaction>
): Repository<TAggregate, TTransaction>
export function defineRepository({
  name,
  store,
  publish,
  aggregate: AggregateClass
}: AnyRepositoryOptions): Repository<AnyAggregate, unknown> &
  FunctionRepository<AggregateState, DomainEvent, unknown> {
  const isPublishing = publish !== undefined
  // Not read from the object, which also has members such as `constructor`
  const translations = new Map(
    Object.entries(
      (publish ?? {}) as Record<
        string,
        Translate<AggregateState, DomainEvent> | 'private'
      >
    )
  )
  const lastInTransaction = new WeakMap<object, Promise<unknown>>()

  /**
   * On a bus, has the message retried, or the transaction rolled back, if work fails that the caller asked for and can't do
   * without, even if the error is caught. Errors that a caller may well expect are thrown outside it. A transaction of the
   * caller's own is theirs to roll back.
   */
  const keepOrRollBack = async <TResult>(
    transaction: unknown,
    work: () => Promise<TResult>
  ): Promise<TResult> => {
    try {
      return await work()
    } catch (error) {
      if (canPublish(transaction)) {
        try {
          if (transaction.returnMessage) {
            await transaction.returnMessage()
          } else {
            await transaction.failTransaction?.(error)
          }
        } catch {
          // The error of the work says more than this one, such as that the message is no longer being handled
        }
      }
      throw error
    }
  }

  /**
   * @returns what tells the transaction apart from others
   * @throws if an aggregate can't be saved in it, or its events would be lost
   */
  const transactionKey = (transaction: unknown): object => {
    if (!isPublishing) {
      if (canPublish(transaction)) {
        throw new PublishMissing(name)
      }
      // That of Knex is a function
      if (!isObject(transaction) && typeof transaction !== 'function') {
        throw new TransactionMissing(name, isPublishing)
      }
      // Drizzle's `db` has the pool that it was made with as `$client`, and its transactions don't
      if (
        isPool(transaction) ||
        isPool((transaction as { $client?: unknown }).$client)
      ) {
        throw new TransactionMissing(name, isPublishing)
      }
      return transaction
    }
    // The bus itself has a transaction() method, so the compiler accepts it as a context
    if (!canPublish(transaction) || !isObject(transaction.transaction)) {
      throw new TransactionMissing(name, isPublishing)
    }
    if (!transaction.returnMessage && !transaction.failTransaction) {
      throw new FailTransactionMissing(name)
    }
    return transaction.transaction
  }

  /**
   * Runs work once whatever else the repository does in the transaction has ended. The handlers of a message share a
   * transaction and run at once, so two that change one aggregate would otherwise always be in each other's way.
   */
  const inTurn = async <TResult>(
    transaction: unknown,
    work: () => Promise<TResult>
  ): Promise<TResult> => {
    let key: object
    try {
      key = transactionKey(transaction)
    } catch (error) {
      return keepOrRollBack(transaction, async () => {
        throw error
      })
    }
    const last = lastInTransaction.get(key) ?? Promise.resolve()
    const turn = last.then(work, work)
    lastInTransaction.set(key, turn)
    try {
      return await turn
    } catch (error) {
      // Promise.all() rejects with the first error. If the caller catches that, the transaction is committed, so those that
      // still wait for their turn have to end first. They can't be waiting for this error.
      let seen: Promise<unknown> | undefined
      while (seen !== lastInTransaction.get(key)) {
        seen = lastInTransaction.get(key)
        await seen?.catch(() => undefined)
      }
      throw error
    }
  }

  const load = async (
    transaction: unknown,
    id: AggregateState['id']
  ): Promise<StoredAggregate<AggregateState> | undefined> => {
    const loaded = await store.load(transaction, id)
    // With text, the next version of 1 would be 11
    if (loaded && !Number.isSafeInteger(loaded.version)) {
      throw new StoreResultInvalid(name, 'load')
    }
    return loaded
  }

  /**
   * @param isSaved what the store returned, which can be anything if its code isn't type checked
   */
  const checkSaved = (
    method: 'insert' | 'update',
    isSaved: unknown
  ): boolean => {
    if (typeof isSaved !== 'boolean') {
      throw new StoreResultInvalid(name, method)
    }
    return isSaved
  }

  const translate = ({ state, events }: AnyAggregate): IntegrationEvent[] =>
    events.flatMap(event => {
      const translation = translations.get(event.type)
      if (!translation) {
        throw new EventNotTranslated(name, event.type)
      }
      if (translation === 'private') {
        return []
      }
      const message: Partial<IntegrationEvent> | undefined = translation(
        event,
        state
      )
      if (typeof message?.$name !== 'string') {
        throw new TranslationNotAMessage(name, event.type)
      }
      return [message as IntegrationEvent]
    })

  /**
   * Saves an aggregate and publishes its events. Everything that can be wrong with the events is found before it's saved.
   * @param save saves the state, and returns whether that's what the database has now
   * @returns what was saved, or `undefined` if it wasn't. Nothing was published then.
   */
  const saveAndPublish = async (
    transaction: unknown,
    aggregate: AnyAggregate,
    save: (aggregate: AnyAggregate) => Promise<boolean>
  ): Promise<AnyAggregate | undefined> => {
    if (
      !isObject(aggregate) ||
      !isObject(aggregate.state) ||
      !Array.isArray(aggregate.events)
    ) {
      throw new ChangeResultInvalid(name)
    }
    closeAggregate(aggregate)
    const { state, events } = aggregate
    const messages = isPublishing ? translate({ state, events }) : []
    if (!(await save({ state, events }))) {
      return undefined
    }
    for (const message of messages) {
      await (transaction as BusContext).publish(message)
    }
    return { state, events }
  }

  return {
    add: async (transaction: unknown, created: AnyAggregate) =>
      inTurn(transaction, async () => {
        const added = await keepOrRollBack(transaction, async () =>
          saveAndPublish(transaction, created, async ({ state }) =>
            checkSaved(
              'insert',
              await store.insert(transaction, state, FIRST_VERSION)
            )
          )
        )
        // Someone who creates an aggregate twice may well expect this, and lose nothing
        if (!added) {
          throw new AggregateAlreadyExists(name, created.state.id)
        }
        return added
      }),

    change: async (
      transaction: unknown,
      id: AggregateState['id'],
      change: (aggregate: any) => unknown
    ): Promise<AggregateChange<AggregateState, DomainEvent>> =>
      inTurn(transaction, async () => {
        const loaded = await keepOrRollBack(transaction, async () =>
          load(transaction, id)
        )
        if (!loaded) {
          throw new AggregateNotFound(name, id)
        }
        const { state, version } = loaded
        // Read now, in case the function changes the state in place
        const { id: loadedId } = state
        const loadedContents = contentsOf(state)
        const aggregate = AggregateClass ? new AggregateClass(state) : undefined
        const result = change(aggregate ?? state)

        return keepOrRollBack(transaction, async () => {
          if (isPromise(result)) {
            if (aggregate) {
              closeAggregate(aggregate)
            }
            // What it throws from now on is because of this error, and nobody waits for it
            result.then(undefined, () => undefined)
            throw new ChangeNotSynchronous(name)
          }
          const changed = await saveAndPublish(
            transaction,
            aggregate ?? (result as AnyAggregate),
            async ({ state: newState, events }) => {
              if (newState.id !== loadedId) {
                throw new AggregateIdChanged(name)
              }
              // Or a request that's repeated would be in the way of others, although it does nothing
              if (
                !events.length &&
                isUnchanged(loadedContents, contentsOf(newState))
              ) {
                return true
              }
              const versions = { from: version, to: version + 1 }
              return checkSaved(
                'update',
                await store.update(transaction, newState, versions)
              )
            }
          )
          if (!changed) {
            throw new AggregateChangedConcurrently(name, id)
          }
          return changed
        })
      })
  }
}
