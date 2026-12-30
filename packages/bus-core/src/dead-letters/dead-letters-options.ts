/**
 * Which dead letters `bus.listDeadLetters()` returns. One has to match every option that's given.
 */
export interface ListDeadLettersOptions {
  /**
   * Only those with one of these as their `id` or `messageId`. An `id` goes first: if a dead letter has it, one with
   * the same text as its `messageId` isn't returned.
   * @default undefined, which is any
   */
  ids?: string[] | undefined

  /**
   * Only messages with this `$name`
   * @default undefined, which is any
   */
  messageName?: string | undefined

  /**
   * Only those that failed at this time or later. One that doesn't say when it failed never matches.
   * @default undefined, which is any
   */
  failedAfter?: Date | undefined

  /**
   * Only those that failed before this time. One that doesn't say when it failed never matches.
   * @default undefined, which is any
   */
  failedBefore?: Date | undefined

  /**
   * The most dead letters to return
   * @default 100
   */
  limit?: number | undefined

  /**
   * Stops looking once it's aborted, and rejects with its reason after what was taken is back. On RabbitMQ and SQS, killing
   * the process instead leaves that to the broker, which counts it as a delivery or hides them for 5 minutes.
   */
  signal?: AbortSignal | undefined
}

/**
 * Which dead letters `bus.replayDeadLetters()` or `bus.removeDeadLetters()` changes
 */
export interface DeadLettersSelection {
  /**
   * The `id` of each dead letter, as `bus.listDeadLetters()` returns it. A `messageId` isn't accepted here, since several
   * can share it. 1,000 at most.
   */
  ids: string[]

  /**
   * Stops once it's aborted, after the dead letter in hand
   */
  signal?: AbortSignal | undefined

  /**
   * Called with the `id` of each dead letter just before it's changed. Write it down at once: if the process is killed, the
   * last one is the only one that can be in doubt, and those before it are done, unless the broker crashed too. They don't
   * come in the order of `ids`.
   */
  onChanging?: ((id: string) => void) | undefined
}
