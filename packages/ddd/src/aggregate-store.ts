import { AggregateState } from './aggregate-state'
import { StoreContext } from './store-context'

/**
 * An aggregate as it was saved
 */
export interface StoredAggregate<TState extends AggregateState> {
  /**
   * The state, without the version
   */
  readonly state: TState

  /**
   * How often it has been saved, as a number
   */
  readonly version: number
}

/**
 * The versions an update goes between
 */
export interface VersionChange {
  /**
   * The version the aggregate was loaded at, which has to be the one that's saved still
   */
  readonly from: number

  /**
   * The version to save it as
   */
  readonly to: number
}

/**
 * The three queries of one kind of aggregate, which you write with the ORM or driver you like. Run each in the
 * transaction of the context, and check them on your own database with `storeChecks()`.
 */
export interface AggregateStore<TState extends AggregateState> {
  /**
   * Loads an aggregate
   * @returns the state and version it was saved with, or `undefined` if there's none with this id
   */
  load(
    ctx: StoreContext,
    id: TState['id']
  ): Promise<StoredAggregate<TState> | undefined>

  /**
   * Saves a new aggregate
   * @returns whether it did: `false`, and not an error, if there's one with its id already
   */
  insert(ctx: StoreContext, state: TState, version: number): Promise<boolean>

  /**
   * Saves a change to an aggregate if its version is still `from`, and compares that in the statement that saves it
   * @returns whether it did: `false`, and not an error, if the version is another by now
   */
  update(
    ctx: StoreContext,
    state: TState,
    version: VersionChange
  ): Promise<boolean>
}
