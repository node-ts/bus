import { AggregateState } from './aggregate-state'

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
 * transaction it's given, and check them on your own database with `storeChecks()`.
 *
 * `TTransaction` is what your driver or ORM runs the queries of a transaction on, such as the client of `pg`, the `tx` of
 * Drizzle or Prisma, or a MongoDB session. The repository passes on what `add()` and `change()` are given.
 * @example
 * const orderStore: AggregateStore<OrderState, PoolClient> = {
 *   async load(client, id) {
 *     const { rows } = await client.query('select status, version from orders where id = $1', [id])
 *     return rows[0] && { state: { id, status: rows[0].status }, version: rows[0].version }
 *   },
 *   …
 * }
 */
export interface AggregateStore<TState extends AggregateState, TTransaction> {
  /**
   * Loads an aggregate
   * @returns the state and version it was saved with, or `undefined` if there's none with this id
   */
  load(
    transaction: TTransaction,
    id: TState['id']
  ): Promise<StoredAggregate<TState> | undefined>

  /**
   * Saves a new aggregate
   * @returns whether it did: `false`, and not an error, if there's one with its id already
   */
  insert(
    transaction: TTransaction,
    state: TState,
    version: number
  ): Promise<boolean>

  /**
   * Saves a change to an aggregate if its version is still `from`, and compares that in the statement that saves it
   * @returns whether it did: `false`, and not an error, if the version is another by now
   */
  update(
    transaction: TTransaction,
    state: TState,
    version: VersionChange
  ): Promise<boolean>
}
