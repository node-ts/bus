import type { ParkedOutgoingMessagesQuery } from './outgoing-message-refusal'

/**
 * Which parked messages `bus.listParkedMessages()` returns
 */
export interface ListParkedMessagesOptions extends Omit<
  ParkedOutgoingMessagesQuery,
  'limit'
> {
  /**
   * The most messages to return
   * @default 100
   */
  limit?: number | undefined
}

/**
 * Which parked messages `bus.replayParkedMessages()` or `bus.removeParkedMessages()` changes
 */
export interface ParkedMessagesSelection {
  /**
   * The `id` of each message, as `bus.listParkedMessages()` returns it. 100 at most.
   */
  ids: string[]
}
