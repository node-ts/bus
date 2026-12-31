/**
 * What an aggregate consists of: plain data, so that any database can store it
 */
export interface AggregateState {
  /**
   * Tells aggregates of one kind apart, and never changes
   */
  readonly id: string | number
}
