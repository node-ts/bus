/**
 * A dead letter, as `bus failed --source dead-letters` reports it. The fields are those of `DeadLetter` in
 * @node-ts/bus-core, with an ISO 8601 timestamp. It never holds the message's body, its attributes or headers, or the stack
 * of the error. Every field but `id` comes from the message, and is left out if it isn't known.
 */
export interface DeadLetterMessage {
  /**
   * Identifies the dead letter, to pass as `--id`
   */
  id: string
  messageId?: string
  messageName?: string
  failedAt?: string
  failedAttempts?: number

  /**
   * What it failed with. The `message` is only there with `--errors`, since it can quote what's in the dead letter. It's
   * left out if the message bus didn't dead-letter it, such as when the broker did.
   */
  error?: { name: string; message?: string }
}

/**
 * How many dead letters in the same queue aren't of this service, and were left alone
 */
export interface OtherDeadLettersReport {
  /**
   * The name of the other service's queue. It's left out for those that don't say whose they are.
   */
  endpoint?: string
  count: number
}

/**
 * The JSON `bus failed list --source dead-letters --json` prints. Fields are only added to it, never renamed or removed,
 * unless `formatVersion` changes.
 */
export interface DeadLetterListReport {
  formatVersion: 1

  /**
   * Where the messages were read from, which is the dead letter queue of the bus' transport
   */
  source: 'dead-letters'

  /**
   * The service that the messages are of, which is the name of its queue
   */
  endpoint: string

  /**
   * The dead letters of the service, up to `--limit`
   */
  messages: DeadLetterMessage[]

  /**
   * Whether there are more than `--limit`
   */
  more: boolean

  /**
   * Whether there may be some that couldn't be seen, such as because someone else was looking at them. The command then
   * exits with 1, unless `--check` found any.
   */
  incomplete: boolean

  /**
   * The dead letters of other services, for as much of the queue as was read
   */
  others: OtherDeadLettersReport[]
}

/**
 * The JSON `bus failed replay --source dead-letters --json` and `bus failed remove --source dead-letters --json` print.
 * Fields are only added to it, never renamed or removed, unless `formatVersion` changes.
 */
export interface DeadLetterChangeReport extends DeadLetterListReport {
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
   * What was given with `--id`, or found first, and wasn't there to change. It's gone or isn't this service's, unless the
   * report is `incomplete`: then someone else may be holding it.
   */
  notFound: string[]

  /**
   * The id of the one that was in hand when it failed. One that was being replayed can be in both the service's queue and
   * the dead letter queue. The `messages` in none of these three are still dead letters.
   */
  inDoubt?: string
}
