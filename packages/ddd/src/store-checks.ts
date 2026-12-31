import { AggregateState } from './aggregate-state'
import { AggregateStore, StoredAggregate } from './aggregate-store'
import { StoreCheckFailed } from './error'
import { StoreContext } from './store-context'
import { isDeepStrictEqual } from './util'

/**
 * What `storeChecks()` checks, and how
 */
export interface StoreCheckOptions<TState extends AggregateState> {
  /**
   * The store to check
   */
  readonly store: AggregateStore<TState>

  /**
   * Runs work in a transaction of its own, which is rolled back if the work throws. At least two have to be able to run at
   * once.
   * @example
   * work => bus.transaction(work)
   */
  readonly transaction: (
    work: (ctx: StoreContext) => Promise<void>
  ) => Promise<void>

  /**
   * Makes a state with an id that the database doesn't have yet. Fill in the optional fields too, so that they're checked.
   */
  readonly create: () => TState

  /**
   * Returns the state with every field changed but the id, to find those that `update()` forgets. Leaving out an optional
   * field is a change too.
   */
  readonly change: (state: TState) => TState
}

/**
 * One check of a store, to run as a test
 */
export interface StoreCheck {
  /**
   * What the store should do, which starts with "should"
   */
  readonly name: string

  /**
   * Runs the check
   * @throws StoreCheckFailed if the store doesn't do it, with what to look for
   */
  readonly run: () => Promise<void>
}

/**
 * Checks that a store does what `AggregateStore` asks, on your own database. Some mistakes only show when two people
 * change something at once or a transaction is rolled back, so other tests seldom find them. It leaves the aggregates it
 * makes in the database.
 * @param options the store, and how to make and change a state for it
 * @returns the checks. Run each as a test, with any test runner.
 * @example
 * for (const { name, run } of storeChecks<OrderState>({
 *   store: orderStore,
 *   transaction: work => bus.transaction(work),
 *   create: () => ({ id: randomUUID(), status: 'awaiting-payment', note: 'Ring twice' }),
 *   change: ({ id }) => ({ id, status: 'paid' })
 * })) {
 *   it(name, run)
 * }
 */
export const storeChecks = <TState extends AggregateState>({
  store,
  transaction,
  create,
  change
}: StoreCheckOptions<TState>): StoreCheck[] => {
  const read = async (
    id: TState['id']
  ): Promise<StoredAggregate<TState> | undefined> => {
    let loaded: StoredAggregate<TState> | undefined
    await transaction(async ctx => {
      loaded = await store.load(ctx, id)
    })
    return loaded
  }

  const insertNew = async (): Promise<TState> => {
    const state = create()
    await transaction(async ctx => {
      await store.insert(ctx, state, 1)
    })
    return state
  }

  const isSaved = async (state: TState, version: number): Promise<boolean> =>
    isDeepStrictEqual(await read(state.id), { state, version })

  const check = (
    name: string,
    help: string,
    passes: () => Promise<boolean>
  ): StoreCheck => ({
    name: `should ${name}`,
    run: async () => {
      if (!(await passes())) {
        throw new StoreCheckFailed(name, help)
      }
    }
  })

  /**
   * Fails if `change` leaves a field as it was, since a store that forgets that one would pass
   */
  const changeEveryField = (state: TState): TState => {
    const changed = change(state)
    const unchanged = Object.keys(state).filter(
      key =>
        key !== 'id' &&
        isDeepStrictEqual(
          state[key as keyof TState],
          changed[key as keyof TState]
        )
    )
    if (unchanged.length) {
      throw new StoreCheckFailed(
        'be checked with every field changed',
        `Have the \`change\` option of storeChecks() change these too: ${unchanged.join(', ')}.`
      )
    }
    return changed
  }

  return [
    check(
      "load undefined for an id that isn't there",
      'Return undefined when there is no row.',
      async () => (await read(create().id)) === undefined
    ),
    check(
      'load what was inserted',
      "Look for a field that's lost, or comes back as another type or as null instead of missing. The version has to be a number.",
      async () => isSaved(await insertNew(), 1)
    ),
    check(
      'load what was updated, and leave the others alone',
      'Look for a field that update() forgets, a condition on the id that is missing, and a version that is not saved as `to`.',
      async () => {
        const other = await insertNew()
        const state = changeEveryField(await insertNew())
        let isUpdated = false
        await transaction(async ctx => {
          isUpdated = await store.update(ctx, state, { from: 1, to: 2 })
        })
        return (
          isUpdated && (await isSaved(state, 2)) && (await isSaved(other, 1))
        )
      }
    ),
    check(
      'return false for an id that is taken, and keep what is there',
      'Insert it with `on conflict do nothing` or the like, and return whether a row was inserted.',
      async () => {
        const state = await insertNew()
        let isInserted = true
        await transaction(async ctx => {
          isInserted = await store.insert(ctx, change(state), 1)
        })
        return !isInserted && (await isSaved(state, 1))
      }
    ),
    check(
      'keep nothing when the transaction is rolled back',
      "A query ran outside the transaction, such as on a connection of the ORM's own. Run each on the transaction in the context.",
      async () => {
        const kept = await insertNew()
        const dropped = create()
        const rollback = new Error('Rolls back the transaction')
        await transaction(async ctx => {
          await store.insert(ctx, dropped, 1)
          await store.update(ctx, change(kept), { from: 1, to: 2 })
          throw rollback
        }).catch((error: unknown) => {
          if (error !== rollback) {
            throw error
          }
        })
        return (
          (await read(dropped.id)) === undefined && (await isSaved(kept, 1))
        )
      }
    ),
    check(
      'let only one of two changes at once through',
      'Compare the version in the update itself, as in `where id = $1 and version = $2`, and not in a query before it.',
      async () => {
        const state = await insertNew()
        let numLoaded = 0
        let bothLoaded = (): void => undefined
        const areLoaded = new Promise<void>(resolve => {
          bothLoaded = resolve
        })
        const attempt = async (): Promise<boolean> => {
          let isSavedByThis = false
          await transaction(async ctx => {
            const loaded = await store.load(ctx, state.id)
            numLoaded++
            if (numLoaded === 2) {
              bothLoaded()
            }
            await areLoaded
            const from = loaded?.version ?? 0
            isSavedByThis = await store.update(ctx, change(state), {
              from,
              to: from + 1
            })
          })
          return isSavedByThis
        }
        // The database may refuse the second with an error, as MongoDB does. One that fails early can't hold up the other.
        const results = await Promise.allSettled(
          [attempt(), attempt()].map(async ended => ended.finally(bothLoaded))
        )
        return (
          results.filter(
            result => result.status === 'fulfilled' && result.value
          ).length === 1
        )
      }
    )
  ]
}
