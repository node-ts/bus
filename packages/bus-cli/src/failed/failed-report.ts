/**
 * Where `bus failed` reads messages from. `stored` is the messages in the bus' persistence that it parked, because the
 * transport kept refusing them.
 */
export type FailedMessageSource = 'stored'

/**
 * A message that failed, as `bus failed` reports it. It never holds the message's body, its attributes or an address.
 */
export interface FailedReportMessage {
  /**
   * Identifies the message, to pass as `--id`. It's its `messageId`.
   */
  id: string

  /**
   * The `$name` of the message
   */
  messageName: string

  /**
   * Whether it's sent as a command, published as an event, or sent as a reply
   */
  kind: 'send' | 'publish' | 'reply'

  /**
   * When it was due to be sent, as an ISO 8601 timestamp
   */
  dueAt: string

  /**
   * When it was parked, as an ISO 8601 timestamp
   */
  parkedAt: string

  /**
   * How many times the transport refused it
   */
  refusals: number

  /**
   * How many times it's been claimed to be sent, which includes the tries that failed in any other way
   */
  attempts: number

  /**
   * What the transport refused it with last
   */
  error: { name: string; message: string }
}

/**
 * The JSON `bus failed list --json` prints. Fields are only added to it, never renamed or removed, unless
 * `formatVersion` changes.
 */
export interface FailedListReport {
  /**
   * The version of this format
   */
  formatVersion: 1

  /**
   * Where the messages were read from
   */
  source: FailedMessageSource

  /**
   * The messages, ordered by `id`, up to `--limit`
   */
  messages: FailedReportMessage[]

  /**
   * Whether there are more than `--limit`
   */
  more: boolean
}

/**
 * The JSON `bus failed replay --json` and `bus failed remove --json` print. Fields are only added to it, never renamed
 * or removed, unless `formatVersion` changes.
 */
export interface FailedChangeReport extends FailedListReport {
  /**
   * What the command does with the messages
   */
  action: 'replay' | 'remove'

  /**
   * Whether it was run with `--dry-run`, so nothing was changed
   */
  dryRun: boolean

  /**
   * The ids of the `messages` that were replayed or removed. It's empty with `--dry-run`.
   */
  changed: string[]

  /**
   * The ids given with `--id`, or found first, that weren't parked, or no longer were when they were to be changed
   */
  notFound: string[]
}
