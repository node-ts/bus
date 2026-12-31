import {
  ConnectionHealth,
  Milliseconds,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { GooglePubSubClients } from './google-pubsub-clients'
import { TRANSPORT_NAME } from './google-pubsub-topology'
import { explainIfDenied, hasCode, StatusCode } from './pubsub-error'

/**
 * How recently the subscription has to have been seen before a copy is published
 */
const SEEN_FOR_MS: Milliseconds = 5_000

/**
 * How often it can look for long, since a project can make 6,000 requests of this kind a minute, for all its services. A few
 * looks can follow each other at once, so that a message that fails now and then is settled without delay.
 */
const LOOK_EVERY_MS: Milliseconds = 500
const MAX_LOOKS_AT_ONCE = 5

/**
 * The same while something waits for it, such as the transport as it stops
 */
const LOOK_EVERY_IF_URGENT_MS: Milliseconds = 100

const LOOK_TIMEOUT_MS: Milliseconds = 10_000

/**
 * How long after a look found that the subscription is missing it looks again, so that `bus.health()` recovers even if there's
 * nothing more to copy
 */
const LOOK_AGAIN_MS: Milliseconds = 5_000

/**
 * Where copies of messages go: the topic of a queue. Pub/Sub accepts what's published to a topic without a subscription, and
 * drops it. So a message may only be acknowledged once its copy was certainly kept, which takes a look at the subscription both
 * before and after it was published. One look serves every copy that was waiting for it.
 */
export class CopyDestination {
  private isStopping = false
  private lookAgainTimer: NodeJS.Timeout | undefined
  private seenAt = -Infinity
  private missing: { since: Date; code: string } | undefined
  /**
   * When the next look can be, if none followed at once
   */
  private pacedAt = -Infinity
  private looking: Promise<void> = Promise.resolve()
  private next: Promise<void> | undefined

  /**
   * @param getNames gets the paths of the topic and its subscription, which are only known once it's connected
   * @param what what's missing if the subscription is, and what doesn't work then, for `bus.health()`
   * @param isUrgent whether looks shouldn't wait for each other at the moment
   */
  constructor(
    private readonly clients: GooglePubSubClients,
    private readonly getNames: () => { topic: string; subscription: string },
    private readonly what: string,
    private readonly isUrgent: () => boolean
  ) {}

  /**
   * That the subscription is missing, if the last look found that
   */
  get health(): ConnectionHealth | undefined {
    return (
      this.missing && {
        status: 'down',
        reason: `${this.what}. Run \`bus provision\` to create it again.`,
        ...this.missing
      }
    )
  }

  /**
   * Notes that the transport receives
   */
  start(): void {
    this.isStopping = false
  }

  /**
   * Has it no longer look by itself whether what's missing is there again
   */
  stop(): void {
    this.isStopping = true
    clearTimeout(this.lookAgainTimer)
  }

  /**
   * Checks, before a copy is published, that it would be kept
   * @throws ResourcesNotProvisioned if it wouldn't
   */
  async assertKeeps(): Promise<void> {
    if (this.missing || performance.now() - this.seenAt > SEEN_FOR_MS) {
      await this.look()
    }
  }

  /**
   * Looks at the subscription, or waits for the next look if there was one a moment ago
   * @returns once a look that began after this was called has found it
   * @throws ResourcesNotProvisioned if it's missing, or attached to another topic
   */
  async look(): Promise<void> {
    this.next ??= this.lookAfterThis()
    return this.next
  }

  private async lookAfterThis(): Promise<void> {
    // How it ended is for those who waited for it
    await this.looking.catch(() => undefined)
    const aheadMs = this.pacedAt - performance.now()
    const waitMs = this.isUrgent()
      ? Math.min(aheadMs, LOOK_EVERY_IF_URGENT_MS)
      : aheadMs - (MAX_LOOKS_AT_ONCE - 1) * LOOK_EVERY_MS
    if (waitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, waitMs))
    }
    // What's asked from here on needs another look
    this.next = undefined
    const now = performance.now()
    this.pacedAt = Math.min(
      Math.max(this.pacedAt, now) + LOOK_EVERY_MS,
      // Urgent looks don't wait for their turn, and those that follow aren't to make up for all of them
      now + MAX_LOOKS_AT_ONCE * LOOK_EVERY_MS
    )
    this.looking = this.request(now)
    return this.looking
  }

  private async request(startedAt: number): Promise<void> {
    const { topic, subscription } = this.getNames()
    let attachedTo: string | null | undefined
    let isDetached = false
    try {
      const [found] = await this.clients.request(
        'look at a subscription',
        LOOK_TIMEOUT_MS,
        async options =>
          this.clients.subscriber.getSubscription({ subscription }, options)
      )
      attachedTo = found.topic
      isDetached = !!found.detached
    } catch (error) {
      if (!hasCode(error, StatusCode.NotFound)) {
        throw explainIfDenied(error, 'roles/pubsub.viewer', subscription)
      }
    }
    if (attachedTo === topic && !isDetached) {
      this.seenAt = startedAt
      this.missing = undefined
      clearTimeout(this.lookAgainTimer)
      return
    }
    this.missing ??= { since: new Date(), code: 'NOT_FOUND' }
    if (!this.isStopping) {
      clearTimeout(this.lookAgainTimer)
      this.lookAgainTimer = setTimeout(() => {
        // Only for the health. Whoever has something to copy looks too, and gets the error.
        this.look().catch(() => undefined)
      }, LOOK_AGAIN_MS)
      this.lookAgainTimer.unref()
    }
    throw new ResourcesNotProvisioned(TRANSPORT_NAME, [
      `Pub/Sub subscription ${subscription}${
        attachedTo
          ? ` (it's ${isDetached ? 'detached' : `attached to ${attachedTo}`} rather than attached to ${topic})`
          : ''
      }`
    ])
  }
}
