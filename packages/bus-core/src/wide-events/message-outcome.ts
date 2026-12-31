/**
 * How an attempt at handling a message ended
 */
export enum MessageOutcome {
  /**
   * It was handled, so it was deleted. With a `Receiver`, its host deletes it.
   */
  Handled = 'handled',
  /**
   * The inbox showed that this endpoint had handled it before, so its handlers were skipped and it was deleted
   */
  Duplicate = 'duplicate',
  /**
   * It failed, and will be delivered again
   */
  Retried = 'retried',
  /**
   * It failed, and was moved to the dead letter queue
   */
  DeadLettered = 'dead-lettered',
  /**
   * It was put back in the queue without counting an attempt, such as because the bus is shutting down, or another message holds
   * the key of the workflow it starts
   */
  SetAside = 'set-aside',
  /**
   * The broker or database failed to delete it, return it or dead-letter it, so it's likely to be delivered again
   */
  SettlementFailed = 'settlement-failed',
  /**
   * `dispose()` stopped waiting for it. It's delivered again, unless it was being settled at that moment.
   */
  Abandoned = 'abandoned'
}
