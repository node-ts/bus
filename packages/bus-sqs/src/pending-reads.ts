import { Milliseconds } from '@node-ts/bus-core'

/**
 * Keeps which reads of the queue haven't been answered, for `connectionHealth()`. Reads that are refused or fail sooner are
 * counted by the bus.
 */
export class PendingReads {
  /**
   * When each read that's waiting began
   */
  private readonly startedAts = new Set<{ at: number }>()
  private lastAnswerAt: Date | undefined
  /**
   * When a read began that got no answer in time and then failed. Only an answer ends that, since the next read may
   * get none either.
   */
  private unansweredSince: number | undefined

  /**
   * @param answerWithinMs how long an answer may take, with the time that a read waits for a message
   */
  constructor(private readonly answerWithinMs: Milliseconds) {}

  /**
   * When a read was last answered
   */
  get answeredAt(): Date | undefined {
    return this.lastAnswerAt
  }

  get isEmpty(): boolean {
    return !this.startedAts.size
  }

  /**
   * When the read began that has had no answer for too long, or `undefined` if there's none
   */
  get overdueSince(): Date | undefined {
    const oldest = Math.min(...[...this.startedAts].map(({ at }) => at))
    const since =
      this.unansweredSince ?? (this.isOverdue(oldest) ? oldest : undefined)
    return since === undefined ? undefined : new Date(since)
  }

  /**
   * Makes a read, and settles as it does
   */
  async track<T>(read: () => Promise<T>): Promise<T> {
    const started = { at: Date.now() }
    this.startedAts.add(started)
    try {
      const answer = await read()
      this.lastAnswerAt = new Date()
      this.unansweredSince = undefined
      return answer
    } catch (error) {
      if (this.isOverdue(started.at)) {
        this.unansweredSince ??= started.at
      }
      throw error
    } finally {
      this.startedAts.delete(started)
    }
  }

  /**
   * Whether a read has had no answer for too long, and neither has any other
   */
  private isOverdue(startedAt: number): boolean {
    return (
      Date.now() - Math.max(startedAt, +(this.lastAnswerAt ?? 0)) >=
      this.answerWithinMs
    )
  }
}
