import { Milliseconds } from '@node-ts/bus-core'

/**
 * The longest message TTL RabbitMQ accepts
 */
export const MAX_RETRY_DELAY: Milliseconds = 2 ** 32 - 1

/**
 * Turns a retry delay from the recoverability policy into a message TTL RabbitMQ accepts: a whole number of
 * milliseconds from 0 to `MAX_RETRY_DELAY`.
 * @param delay the delay the bus passed to `returnMessage`
 * @returns the delay rounded up and clamped to the TTL range
 */
export const toRetryDelay = (delay: Milliseconds): Milliseconds => {
  if (Number.isNaN(delay)) {
    return 0
  }
  return Math.min(Math.max(Math.ceil(delay), 0), MAX_RETRY_DELAY)
}

/**
 * The delay of every retry queue a message can wait in: each power of four from 64 ms up to the longest delay RabbitMQ
 * accepts. Each queue costs the broker something, so there are no more than keep a message's wait reasonable.
 */
export const RETRY_QUEUE_DELAYS: Milliseconds[] = Array.from(
  { length: 14 },
  (_, index) => 4 ** (index + 3)
)

/**
 * Picks the retry queue a delayed message waits in, which is the first whose delay is long enough.
 *
 * RabbitMQ only expires messages from the head of a queue, so a message waits for the ones ahead of
 * it to expire first. Grouping similar delays keeps that wait under the queue's delay: a message waits
 * at most four times its own delay, or 64 ms, and never less than its own.
 * @param delay a delay from `toRetryDelay`
 * @returns the upper bound of the delays the queue holds, in milliseconds
 */
export const toRetryQueueDelay = (delay: Milliseconds): Milliseconds =>
  RETRY_QUEUE_DELAYS.find(queueDelay => queueDelay >= delay)!
