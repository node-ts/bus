/**
 * Which stored messages a claim returns, and how long it holds them
 */
export interface ClaimOutgoingMessagesOptions {
  /**
   * The most messages to return
   */
  limit: number
  /**
   * How long the caller has to send and delete a message claimed for the first time
   */
  leaseMs: number
  /**
   * The longest a message is leased for, however many times it's been claimed
   */
  maxLeaseMs: number
  /**
   * The time to claim at instead of the store's clock, such as in a test
   */
  now?: Date
}
