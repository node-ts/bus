import { Milliseconds } from '@node-ts/bus-core'

/**
 * How many times in a row the consumer must be idle before it's checked. A busy service is therefore never checked.
 */
const IDLE_COUNT = 3

/**
 * What it checks: the consumer
 */
export interface CheckedConsumer {
  /**
   * Whether it's consuming, and every message it received is settled, so the broker would deliver another
   */
  readonly isIdle: boolean
  /**
   * Replaces the consumer if the broker may have stopped delivering to it. It never throws.
   */
  checkDelivery(): Promise<void>
}

/**
 * Has the consumer checked once nothing has arrived for a while, since the broker can stop delivering without saying so
 */
export class RabbitMqDeliveryCheck {
  private timer: NodeJS.Timeout | undefined
  private isChecking = false
  /**
   * How many times in a row the consumer was idle, with no message delivered in between
   */
  private idleCount = 0

  /**
   * @param consumer the consumer to check
   * @param intervalMs how often to see whether it's idle
   */
  constructor(
    private readonly consumer: CheckedConsumer,
    private readonly intervalMs: Milliseconds
  ) {}

  /**
   * Whether the consumer has been idle for long enough to check it, and nothing was delivered since
   */
  get isQuiet(): boolean {
    return this.idleCount >= IDLE_COUNT
  }

  /**
   * Starts checking, without keeping the process running
   */
  start(): void {
    this.stop()
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    clearInterval(this.timer)
    this.idleCount = 0
  }

  /**
   * Called for each message that's delivered
   */
  delivered(): void {
    this.idleCount = 0
  }

  private async tick(): Promise<void> {
    // A broker with an alarm may not answer until that's cleared
    if (this.isChecking) {
      return
    }
    this.idleCount = this.consumer.isIdle ? this.idleCount + 1 : 0
    if (!this.isQuiet) {
      return
    }
    this.isChecking = true
    await this.consumer.checkDelivery()
    this.isChecking = false
    this.idleCount = 0
  }
}
