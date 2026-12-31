import { Milliseconds } from '@node-ts/bus-core'
import { GooglePubSubMessage } from './google-pubsub-message'

/**
 * How much of a lease has to be left for a message to count as held, since Pub/Sub's clock started before the message got here
 */
const MARGIN = 0.1

/**
 * Knows until when Pub/Sub holds each message for this process. Pub/Sub itself doesn't say: it accepts a request about a
 * message that it has already delivered again.
 *
 * Times are those of `performance.now()`, so that a clock that's set doesn't change them.
 */
export class MessageLeases {
  private readonly heldUntil = new WeakMap<GooglePubSubMessage, number>()
  /**
   * The last delivery of each message that isn't settled, by its subscription and id
   */
  private readonly latest = new Map<string, GooglePubSubMessage>()

  /**
   * @param leaseMs how long Pub/Sub holds a message for, once `initialize()` has read it from the subscriptions
   */
  constructor(public leaseMs: Milliseconds) {}

  /**
   * Notes a message that was received. An earlier delivery of it that's still handled here has lost it.
   * @param heldSince a time at which Pub/Sub hadn't sent it yet, or only just had
   */
  begin(message: GooglePubSubMessage, heldSince: number): void {
    const key = keyOf(message)
    const earlier = this.latest.get(key)
    if (earlier) {
      this.heldUntil.set(earlier, -Infinity)
    }
    this.latest.set(key, message)
    this.heldUntil.set(message, heldSince + this.leaseMs)
  }

  /**
   * Notes that Pub/Sub was asked to hold a message for longer. That does nothing for one that wasn't held anymore.
   * @param askedAt when it was asked
   */
  extend(
    message: GooglePubSubMessage,
    askedAt: number,
    holdMs: Milliseconds
  ): void {
    const heldUntil = this.heldUntil.get(message)
    if (heldUntil !== undefined && heldUntil > askedAt) {
      this.heldUntil.set(message, askedAt + holdMs)
    }
  }

  /**
   * How much longer a message is certainly held for, which is 0 if it may have been delivered again. One that this transport
   * didn't receive is taken to have been received now.
   */
  remainingMs(message: GooglePubSubMessage): Milliseconds {
    const heldUntil = this.heldUntil.get(message)
    return heldUntil === undefined
      ? this.leaseMs
      : Math.max(0, heldUntil - performance.now() - this.leaseMs * MARGIN)
  }

  /**
   * Whether the message was delivered to this process again
   */
  isDeliveredAgain(message: GooglePubSubMessage): boolean {
    return this.heldUntil.get(message) === -Infinity
  }

  /**
   * Forgets a message that's settled, or left for Pub/Sub to deliver again
   */
  end(message: GooglePubSubMessage): void {
    const key = keyOf(message)
    if (this.latest.get(key) === message) {
      this.latest.delete(key)
    }
  }
}

const keyOf = ({ subscription, id }: GooglePubSubMessage): string =>
  `${subscription} ${id}`
