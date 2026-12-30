/**
 * Which parked messages `bus.listParkedMessages()` returns
 */
export interface ListParkedMessagesOptions {
  /**
   * Only messages with these ids
   * @default undefined, which is any
   */
  ids?: string[] | undefined

  /**
   * Only messages with this `$name`
   * @default undefined, which is any
   */
  messageName?: string | undefined

  /**
   * The most messages to return
   * @default 100
   */
  limit?: number | undefined

  /**
   * Continues after the message with this id, which is the last one of the page before
   * @default undefined, which starts from the first
   */
  after?: string | undefined
}

/**
 * Which parked messages `bus.replayParkedMessages()` or `bus.removeParkedMessages()` changes
 */
export interface ParkedMessagesSelection {
  /**
   * The `id` of each message, as `bus.listParkedMessages()` returns it
   */
  ids: string[]
}
