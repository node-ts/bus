/**
 * A message that a service received and couldn't handle, as `bus.listDeadLetters()` returns it. It never holds the
 * message's body, attributes, headers or return address, or the error's stack.
 *
 * Every field but `id` comes from the message, so check it before relying on it, and escape it before showing it: a
 * sender can set some of them to anything. Texts other than the `messageId` are cut off at 1,000 characters.
 */
export interface DeadLetter {
  /**
   * Identifies the dead letter, to replay or remove it. A message that fails again gets another one.
   */
  id: string

  /**
   * The `messageId` of the message, if it has one. Several dead letters can share it, such as one event that failed twice.
   */
  messageId: string | undefined

  /**
   * The `$name` of the message, or `undefined` if its body can't be read
   */
  messageName: string | undefined

  /**
   * When it was dead-lettered. It's `undefined` if the broker moved it, such as at a delivery limit.
   */
  failedAt: Date | undefined

  /**
   * How many times handling it failed. It's `undefined` if the broker moved it.
   */
  failedAttempts: number | undefined

  /**
   * What it failed with last. It's `undefined` if the broker moved it.
   */
  error: DeadLetterError | undefined
}

/**
 * The error a dead letter failed with
 */
export interface DeadLetterError {
  name: string

  /**
   * The text of the error. It's from your handler or a library it calls, so it can quote what's in the message, such as
   * `card 4111… refused`.
   */
  message: string
}

/**
 * How many dead letters on a shared queue aren't this service's
 */
export interface OtherDeadLetters {
  /**
   * The name of the other service's queue. It's left out for those that don't say whose they are, such as one put there by
   * hand.
   */
  endpoint?: string

  count: number
}

/**
 * What `bus.listDeadLetters()` found
 */
export interface DeadLetterList {
  /**
   * The service they're of, which is the `endpointName` of the transport. Replaying puts them in this queue.
   */
  endpoint: string

  /**
   * The service's own dead letters, in the order the broker gives them
   */
  deadLetters: DeadLetter[]

  /**
   * Whether there are more than `limit`
   */
  more: boolean

  /**
   * Whether there may be dead letters that couldn't be seen, such as because someone else is looking at them on RabbitMQ or
   * SQS. Finding none then doesn't mean that there are none, so look again a little later.
   */
  incomplete: boolean

  /**
   * The dead letters of other services on the same queue, for as much of it as was read, the most first. They're never
   * changed. A sender can make up any number of names, so don't show them all.
   */
  others: OtherDeadLetters[]
}

/**
 * What `bus.replayDeadLetters()` or `bus.removeDeadLetters()` did
 */
export interface DeadLettersChange {
  /**
   * The ids of those it replayed or removed
   */
  changed: string[]

  /**
   * The ids it didn't find. They're gone or aren't of this service, unless the look was `incomplete`: then they can still
   * be there too. It doesn't have those that it didn't get to because the `signal` was aborted.
   */
  notFound: string[]

  /**
   * Whether there may be dead letters that it couldn't see, such as because someone else holds them. It's always `false` if
   * every id was found.
   */
  incomplete: boolean
}
