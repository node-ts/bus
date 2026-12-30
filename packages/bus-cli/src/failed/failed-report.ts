/**
 * A stored message that a bus parked, as `bus failed --source stored` reports it. The fields are those of
 * `ParkedOutgoingMessage` in @node-ts/bus-core, with ISO 8601 timestamps. It never holds the message's body, its
 * attributes or an address.
 */
export interface StoredFailedMessage {
  /**
   * Identifies the message, to pass as `--id`. It's its `messageId`.
   */
  id: string
  messageName: string
  kind: 'send' | 'publish' | 'reply'
  dueAt: string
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
 * The JSON `bus failed list --source stored --json` prints. Fields are only added to it, never renamed or removed,
 * unless `formatVersion` changes. Another source has a type of its own.
 */
export interface StoredFailedListReport {
  formatVersion: 1

  /**
   * Where the messages were read from, which is the persistence of the bus
   */
  source: 'stored'

  /**
   * The messages, ordered by `id`, up to `--limit`
   */
  messages: StoredFailedMessage[]

  /**
   * Whether there are more than `--limit`
   */
  more: boolean
}

/**
 * The JSON `bus failed replay --source stored --json` and `bus failed remove --source stored --json` print. Fields are
 * only added to it, never renamed or removed, unless `formatVersion` changes.
 */
export interface StoredFailedChangeReport extends StoredFailedListReport {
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
   * The ids given with `--id`, or found first, that weren't changed: they aren't parked, or something else was changing
   * them
   */
  notFound: string[]
}
