import { ConnectionHealth } from '@node-ts/bus-core'
import { isConnectionProblem, nameOfCode } from './pubsub-error'

interface Outage {
  since: Date
  code: string | undefined
}

interface LostConnection extends Outage {
  /**
   * When the last poll failed
   */
  failedAt: number
}

/**
 * Keeps what the polls say of the connection, for `connectionHealth()`
 */
export class PollHealth {
  private startedAt = new Date()
  private answeredAt: Date | undefined
  /**
   * Set while Pub/Sub can't be reached. Any answer ends it.
   */
  private lost: LostConnection | undefined
  /**
   * The subscriptions that Pub/Sub refuses to be polled, such as one that was deleted. Each only ends with an answer of its
   * own.
   */
  private readonly refused = new Map<string, Outage>()

  /**
   * @param getLastAnswer gets when Pub/Sub last answered any request. While every worker is busy nothing is polled, but
   * messages are still renewed and acknowledged.
   */
  constructor(private readonly getLastAnswer: () => Date | undefined) {}

  /**
   * Forgets what it knew, as the receiver starts
   */
  start(): void {
    this.startedAt = new Date()
    this.answeredAt = undefined
    this.lost = undefined
    this.refused.clear()
  }

  answered(subscription: string): void {
    this.answeredAt = new Date()
    this.lost = undefined
    this.refused.delete(subscription)
  }

  /**
   * @param since when Pub/Sub was asked, if it didn't answer
   */
  failed(subscription: string, error: unknown, since: Date): void {
    const outage = { since, code: nameOfCode(error) }
    if (isConnectionProblem(error)) {
      this.lost = {
        ...(this.isLost() ? this.lost! : outage),
        failedAt: Date.now()
      }
      return
    }
    // It answered, so the connection works
    this.lost = undefined
    if (!this.refused.has(subscription)) {
      this.refused.set(subscription, outage)
    }
  }

  report(): ConnectionHealth {
    const { answeredAt } = this
    const answered = answeredAt ? { answeredAt } : {}
    if (this.isLost()) {
      const { since, code } = this.lost!
      return {
        status: 'down',
        reason: 'Pub/Sub does not answer',
        since,
        code,
        ...answered
      }
    }
    const [refusal] = this.refused.values()
    if (refusal) {
      return {
        status: 'down',
        reason: 'Pub/Sub refuses to be polled for messages',
        ...refusal,
        ...answered
      }
    }
    return answeredAt
      ? { status: 'up', answeredAt }
      : {
          status: 'down',
          since: this.startedAt,
          reason: 'Pub/Sub has not answered yet'
        }
  }

  private isLost(): boolean {
    return !!this.lost && this.lost.failedAt >= +(this.getLastAnswer() ?? 0)
  }
}
