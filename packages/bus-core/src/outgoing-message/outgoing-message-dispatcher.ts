/**
 * Sends one kind of message in a store once it's due. Each started bus runs two on the same store: a
 * `ScheduledMessageDispatcher` for sends and publishes, and a `ReplyDispatcher` for replies. Each only claims its own
 * kind, so replies to addresses that don't work never hold up, or pause, anything else.
 *
 * Messages are claimed with a lease, so several processes that share a store send each message once. A message is
 * only ever deleted once it's sent, even if that's after its send timed out, so delivery is at least once and nothing
 * is dropped.
 */
export interface OutgoingMessageDispatcher {
  /**
   * Starts checking the store for due messages. Does nothing if it's already running.
   */
  start(): void
  /**
   * Stops checking the store, and waits for every send that's started to finish. A send that already timed out is
   * waited for for up to another `sendTimeoutMs`.
   */
  stop(): Promise<void>
  /**
   * Tells the dispatcher this process stored a message, so that it's sent when it's due rather than on the next
   * check of the store. Does nothing while sending is paused.
   * @param dueAt when the stored message is due
   */
  scheduled(dueAt: Date): void
  /**
   * Checks the store once and sends the messages that are due. It never throws.
   */
  dispatchDueMessages(): Promise<void>
}
