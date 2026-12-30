import { ConnectionHealth, Milliseconds } from '@node-ts/bus-core'
import { lastError } from './client-error'

/**
 * How long the client can take to open a link and say so, or that it couldn't
 */
const OPENING_MS: Milliseconds = 60_000

/**
 * How long the client can take to fail again: four attempts of a minute, 30 seconds apart
 */
const FAILS_AGAIN_WITHIN_MS: Milliseconds = 6 * 60_000

/**
 * How long the first link has to stay open to count, as the bus is ready from then on. Service Bus also opens one to a
 * queue that doesn't exist, or that the service may not receive from, and only then closes it with an error.
 */
const FIRST_STAYS_OPEN_MS: Milliseconds = 5_000

/**
 * How long a link that worked before has to stay open once it opens again. The bus is unhealthy once it's been down for
 * 5 seconds, which a link that was only dropped shouldn't be.
 */
const STAYS_OPEN_MS: Milliseconds = 1_000

/**
 * What's known of the link that receives from the queue, since the bus was last started. The client opens it again by
 * itself, however long that takes, and calls hooks as it does that aren't in its types.
 *
 * Until it has called them once, it may be a version that doesn't have them. Nothing would then say that the link of a quiet
 * queue is open, and a bus that works would never be ready. So until then, what's wrong is only believed for as long as it
 * can take to hear of it again, and after that it's unknown.
 */
export class LinkState {
  private readonly startedAt = new Date()
  private lastOpenAt: Date | undefined
  /**
   * When the link opened, until it has stayed open for long enough
   */
  private openedAt: Date | undefined
  /**
   * Whether the client has failed since it last began to open the link
   */
  private hasAttemptFailed = false
  private failure:
    { since: Date; lastAt: Date; code: string | undefined } | undefined
  /**
   * Since when the connection has been seen closed
   */
  private closedSince: Date | undefined

  /**
   * @param isConnectionOpen whether the client's connection is open, or undefined if that can't be told
   * @param isHookKnown whether the client has said that a link opened before
   */
  constructor(
    private readonly isConnectionOpen: () => boolean | undefined,
    private isHookKnown = false
  ) {}

  /**
   * Whether the client says when a link opens
   */
  get saysWhenOpened(): boolean {
    return this.isHookKnown
  }

  /**
   * Called when the client begins to open the link
   */
  opening(): void {
    this.hasAttemptFailed = false
  }

  /**
   * Called each time the client has opened the link. It may have been closed again before this.
   */
  opened(): void {
    this.isHookKnown = true
    if (!this.hasAttemptFailed) {
      this.openedAt = new Date()
    }
  }

  /**
   * Called when a message arrives, so the link is open
   */
  received(): void {
    this.openedAt = undefined
    this.works(new Date())
  }

  /**
   * Called when the client couldn't open the link or receive on it, and will try again
   */
  failed(error: unknown): void {
    this.checkStaysOpen()
    this.openedAt = undefined
    this.hasAttemptFailed = true
    const { code } = (lastError(error) ?? {}) as { code?: unknown }
    const lastAt = new Date()
    this.failure = {
      since: this.failure?.since ?? lastAt,
      lastAt,
      code: typeof code === 'string' ? code : undefined
    }
  }

  get health(): ConnectionHealth {
    this.checkStaysOpen()
    const { lastOpenAt: answeredAt, failure } = this
    if (failure && this.isBelieved(failure.lastAt, FAILS_AGAIN_WITHIN_MS)) {
      return {
        status: 'down',
        since: failure.since,
        answeredAt,
        reason: 'Could not receive from the queue',
        code: failure.code
      }
    }
    if (!answeredAt) {
      return !failure && this.isBelieved(this.startedAt, OPENING_MS)
        ? {
            status: 'down',
            since: this.startedAt,
            reason: 'The link to the queue is not open yet'
          }
        : { status: 'unknown' }
    }
    // A broker that stops answering closes it long before the client says that it failed
    if (this.isConnectionOpen() === false) {
      this.closedSince ??= new Date()
      return {
        status: 'down',
        since: this.closedSince,
        answeredAt,
        reason: 'Lost the connection to Service Bus'
      }
    }
    this.closedSince = undefined
    return failure ? { status: 'unknown' } : { status: 'up', answeredAt }
  }

  private checkStaysOpen(): void {
    const { openedAt } = this
    const staysOpenMs = this.lastOpenAt ? STAYS_OPEN_MS : FIRST_STAYS_OPEN_MS
    if (openedAt && Date.now() - +openedAt >= staysOpenMs) {
      this.openedAt = undefined
      this.works(openedAt)
    }
  }

  private works(at: Date): void {
    this.lastOpenAt = at
    this.failure = undefined
  }

  private isBelieved(at: Date, forMs: Milliseconds): boolean {
    return this.isHookKnown || Date.now() - +at < forMs
  }
}
