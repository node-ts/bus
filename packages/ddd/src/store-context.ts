/**
 * What a store is given: whatever holds the open transaction. Pass it to the accessor of your persistence, such as
 * `postgresTransaction(ctx)` or `mongoSession(ctx)`.
 */
export interface StoreContext {
  /**
   * The transaction that every query of the store has to run in
   */
  readonly transaction?: unknown
}
