import { Logger, Milliseconds, serializeError } from '@node-ts/bus-core'
import { isNotFound } from './broker-error'

/**
 * How many checks in a row must find messages that aren't delivered, before consuming again. One could be on its way.
 */
const MIN_CHECKS = 2

/**
 * The most checks in a row it takes. It doubles each time that consuming again didn't help, since something else must then
 * hold the messages back, such as a queue that delivers to one consumer at a time.
 */
const MAX_CHECKS = 64

/**
 * How many checks in a row without a message, before consuming again on a broker that can lose a consumer
 */
const IDLE_CHECKS = 3

/**
 * What it checks: the consumer
 */
export interface CheckedConsumer {
  /**
   * Whether it's consuming, and every message it received is settled, so the broker would deliver another
   */
  readonly isIdle: boolean
  /**
   * Whether the broker can stop delivering to it without saying so
   */
  readonly canBeLost: boolean
  /**
   * Asks the broker how many messages wait in the queue, other than those it has delivered
   * @throws the broker's error if the queue can't be used
   */
  countWaiting(): Promise<number>
  /**
   * Replaces the consumer, or leaves it as it is if the broker refuses that
   * @param waiting how many messages wait in the queue, if it's known that they aren't delivered
   * @throws the broker's error if it refuses
   */
  consumeAgain(waiting?: number): Promise<void>
  /**
   * Restores the queue and the consumer, since the queue is missing
   */
  queueMissing(): void
}

/**
 * Consumes again when the broker may have stopped delivering. On RabbitMQ 3.13, that's what happens when a quorum queue is
 * deleted and declared again within about 50 ms: the consumer isn't cancelled, and is still listed, but gets no message of
 * the new queue.
 *
 * The broker counts as many of the new queue's messages as the consumer can handle at a time as delivered to it. So on a
 * busy service, messages that wait show that it was lost, but on a quiet one nothing does. On a broker where it's common,
 * an idle consumer is therefore replaced now and then, whether it was lost or not.
 */
export class RabbitMqDeliveryCheck {
  private timer: NodeJS.Timeout | undefined
  private isChecking = false
  /**
   * How many checks in a row found the consumer idle, and none that was delivered meanwhile
   */
  private idleChecks = 0
  /**
   * How many of those also found messages waiting
   */
  private waitingChecks = 0
  private checksNeeded = MIN_CHECKS

  /**
   * @param consumer the consumer to check
   * @param intervalMs how often to check
   * @param logger the transport's logger
   */
  constructor(
    private readonly consumer: CheckedConsumer,
    private readonly intervalMs: Milliseconds,
    private readonly logger: Logger
  ) {}

  /**
   * Starts checking, without keeping the process running
   */
  start(): void {
    this.stop()
    this.timer = setInterval(() => void this.check(), this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    clearInterval(this.timer)
    this.reset()
  }

  /**
   * Called for each message that's delivered
   */
  delivered(): void {
    this.reset()
    this.checksNeeded = MIN_CHECKS
  }

  private reset(): void {
    this.idleChecks = 0
    this.waitingChecks = 0
  }

  /**
   * Checks, unless messages are being handled, so it costs a busy service nothing. It never throws.
   */
  private async check(): Promise<void> {
    // A broker with an alarm may not answer until that's cleared
    if (this.isChecking) {
      return
    }
    if (!this.consumer.isIdle) {
      this.reset()
      return
    }
    this.isChecking = true
    this.idleChecks++
    this.waitingChecks++
    try {
      const waiting = await this.consumer.countWaiting()
      if (!waiting) {
        this.waitingChecks = 0
      }
      // Both are 0 if a message was delivered meanwhile
      if (!this.consumer.isIdle || !this.idleChecks) {
        return
      }
      if (this.waitingChecks >= this.checksNeeded) {
        this.checksNeeded = Math.min(this.checksNeeded * 2, MAX_CHECKS)
        this.reset()
        await this.consumer.consumeAgain(waiting)
      } else if (this.idleChecks >= IDLE_CHECKS && this.consumer.canBeLost) {
        this.reset()
        await this.consumer.consumeAgain()
      }
    } catch (error) {
      this.reset()
      if (isNotFound(error)) {
        this.consumer.queueMissing()
        return
      }
      this.logger.debug('Could not check that messages are delivered', {
        error: serializeError(error)
      })
    } finally {
      this.isChecking = false
    }
  }
}
