import { AggregateState } from './aggregate-state'
import { AggregateStore, StoredAggregate } from './aggregate-store'
import { StoreCheckFailed } from './error'
import { isDeepStrictEqual } from './util'

/**
 * How long a transaction waits for the other to get as far, before it goes on. A store may lock what it loads, and then the
 * other can't until this one ends.
 */
const MEETING_TIMEOUT_MS = 1_000

/**
 * Has two transactions wait for each other
 * @returns what each calls to wait, and what lets both go on at once
 */
const meetingOfTwo = (): { arrive: () => Promise<void>; end: () => void } => {
  let numArrived = 0
  let end = (): void => undefined
  const ended = new Promise<void>(resolve => {
    end = resolve
  })
  return {
    arrive: async () => {
      numArrived++
      if (numArrived === 2) {
        end()
      }
      const timer = setTimeout(end, MEETING_TIMEOUT_MS)
      await ended
      clearTimeout(timer)
    },
    end
  }
}

/**
 * What `storeChecks()` checks, and how
 */
export interface StoreCheckOptions<
  TState extends AggregateState,
  TTransaction
> {
  /**
   * The store to check
   */
  readonly store: AggregateStore<TState, TTransaction>

  /**
   * Runs work in a transaction of its own, which is rolled back if the work throws. At least two have to be able to run at
   * once.
   * @example
   * work => inTransaction(pool, work)
   */
  readonly transaction: (
    work: (transaction: TTransaction) => Promise<void>
  ) => Promise<void>

  /**
   * Makes a state with an id that the database doesn't have yet. Fill in the optional fields too, so that they're checked.
   */
  readonly create: () => NoInfer<TState>

  /**
   * Returns the state with every field changed but the id, to find those that `update()` forgets. Leaving out an optional
   * field is a change too.
   */
  readonly change: (state: NoInfer<TState>) => NoInfer<TState>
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
 * for (const { name, run } of storeChecks<OrderState, PoolClient>({
 *   store: orderStore,
 *   transaction: work => inTransaction(pool, work),
 *   create: () => ({ id: randomUUID(), status: 'awaiting-payment', note: 'Ring twice' }),
 *   change: ({ id }) => ({ id, status: 'paid' })
 * })) {
 *   it(name, run)
 * }
 */
export const storeChecks = <TState extends AggregateState, TTransaction>({
  store,
  transaction,
  create,
  change
}: StoreCheckOptions<TState, TTransaction>): StoreCheck[] => {
  const read = async (
    id: TState['id']
  ): Promise<StoredAggregate<TState> | undefined> => {
    let loaded: StoredAggregate<TState> | undefined
    await transaction(async tx => {
      loaded = await store.load(tx, id)
    })
    return loaded
  }

  const insertNew = async (): Promise<TState> => {
    const state = create()
    await transaction(async tx => {
      await store.insert(tx, state, 1)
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
      'load what was inserted earlier in the transaction',
      'A query of load() ran outside the transaction, such as without the session on MongoDB. Two changes in one transaction would then always conflict.',
      async () => {
        const state = create()
        let loaded: StoredAggregate<TState> | undefined
        await transaction(async tx => {
          await store.insert(tx, state, 1)
          loaded = await store.load(tx, state.id)
        })
        return isDeepStrictEqual(loaded, { state, version: 1 })
      }
    ),
    check(
      'load what was updated, and leave the others alone',
      'Look for a field that update() forgets, a condition on the id that is missing, and a version that is not saved as `to`. If `change` returns a field as undefined, leave the field out instead.',
      async () => {
        const other = await insertNew()
        const state = changeEveryField(await insertNew())
        let isUpdated = false
        await transaction(async tx => {
          isUpdated = await store.update(tx, state, { from: 1, to: 2 })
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
        await transaction(async tx => {
          isInserted = await store.insert(tx, change(state), 1)
        })
        return !isInserted && (await isSaved(state, 1))
      }
    ),
    check(
      "return false when it updates an id that isn't there, and save nothing",
      'Look for an update that inserts what it does not find, such as an upsert or the save() of an ORM.',
      async () => {
        const state = create()
        let isUpdated = true
        await transaction(async tx => {
          isUpdated = await store.update(tx, state, { from: 1, to: 2 })
        })
        return !isUpdated && (await read(state.id)) === undefined
      }
    ),
    check(
      'return false for a version that is no longer the last, and keep what is there',
      'Compare the version with `from`, save it as `to`, and write nothing before the version was compared, such as the rows of its lines.',
      async () => {
        const state = await insertNew()
        const changed = change(state)
        await transaction(async tx => {
          await store.update(tx, changed, { from: 1, to: 2 })
          await store.update(tx, state, { from: 2, to: 3 })
        })
        let isUpdated = false
        // It may also throw, which rolls back what it wrote
        await transaction(async tx => {
          isUpdated = await store.update(tx, changed, { from: 1, to: 2 })
        }).catch(() => {
          isUpdated = false
        })
        return !isUpdated && (await isSaved(state, 3))
      }
    ),
    check(
      'keep nothing when the transaction is rolled back',
      "A query ran outside the transaction, such as on a connection of the ORM's own. Run each on the transaction that the store is given.",
      async () => {
        const kept = await insertNew()
        const dropped = create()
        const rollback = new Error('Rolls back the transaction')
        await transaction(async tx => {
          await store.insert(tx, dropped, 1)
          await store.update(tx, change(kept), { from: 1, to: 2 })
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
        const meeting = meetingOfTwo()
        const versions: number[] = []
        const attempt = async (): Promise<void> => {
          let from = 0
          let isUpdated = false
          await transaction(async tx => {
            const loaded = await store.load(tx, state.id)
            await meeting.arrive()
            from = loaded?.version ?? 0
            isUpdated = await store.update(tx, change(state), {
              from,
              to: from + 1
            })
          })
          if (isUpdated) {
            versions.push(from)
          }
        }
        // The database may refuse the second with an error, as MongoDB does. One that fails early can't hold up the other.
        await Promise.allSettled(
          [attempt(), attempt()].map(async ended => ended.finally(meeting.end))
        )
        // A store that locks the row as it loads it lets both through, the second from the version that the first saved
        return versions.length > 0 && new Set(versions).size === versions.length
      }
    ),
    check(
      'let only one of two inserts of an id at once through',
      'Have the database keep ids unique, with a primary key or a unique index. A query that looks for the id first does not see what another transaction is saving.',
      async () => {
        const state = create()
        const meeting = meetingOfTwo()
        let numInserted = 0
        const attempt = async (): Promise<void> => {
          let isInserted = false
          await transaction(async tx => {
            isInserted = await store.insert(tx, state, 1)
            await meeting.arrive()
          })
          if (isInserted) {
            numInserted++
          }
        }
        await Promise.allSettled(
          [attempt(), attempt()].map(async ended => ended.finally(meeting.end))
        )
        return numInserted === 1
      }
    )
  ]
}
