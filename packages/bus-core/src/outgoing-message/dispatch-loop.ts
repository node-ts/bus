import { RequestTracker } from '../health/request-tracker'
import { Logger } from '../logger'
import { Milliseconds, serializeError } from '../util'
import { OutgoingMessage } from './outgoing-message'
import type { OutgoingMessageDispatcherOptions } from './outgoing-message-dispatcher-options'

/**
 * How long a claim may take before the store counts as not answering. It isn't given up on.
 */
const CLAIM_ANSWER_MS: Milliseconds = 10_000

/**
 * Decides when a dispatcher checks its store: every `pollIntervalMs`, and sooner when this process stores a message
 * that's due before then. While it's paused, it checks after `pauseMs` instead, which doubles up to `maxPauseMs` each
 * time the dispatcher finds sending still doesn't work.
 */
export class DispatchLoop {
  private running = false
  private stopping = false
  private loop: Promise<void> | undefined
  /**
   * Ends the wait for the next check. It's only set while waiting.
   */
  private wake: (() => void) | undefined
  private wakeTimer: NodeJS.Timeout | undefined
  private wakeAt = Infinity
  /**
   * The earliest message stored while the store was being checked, which the next wait ends for
   */
  private earliestScheduledAt = Infinity
  private paused = false
  /**
   * Whether it's paused because the store couldn't be claimed from, which the next claim that works ends
   */
  private pausedByClaim = false
  private pausedAt = 0
  private pauseMs: number
  private lastErrorLoggedAt = -Infinity
  private errorsSinceLastLog = 0
  /**
   * Whether the store can be claimed from, for `bus.health()`
   */
  readonly claims = new RequestTracker({
    reason: 'Stored messages could not be claimed from the persistence',
    answerWithinMs: CLAIM_ANSWER_MS
  })

  /**
   * @param dispatch checks the store and sends what's due. It must not throw.
   * @param sendsKind what the dispatcher sends, as its logs name them
   */
  constructor(
    private readonly dispatch: () => Promise<void>,
    private readonly logger: Logger,
    private readonly sendsKind: string,
    private readonly options: Pick<
      OutgoingMessageDispatcherOptions,
      'pollIntervalMs' | 'pauseMs' | 'maxPauseMs' | 'errorLogIntervalMs'
    >
  ) {
    this.pauseMs = options.pauseMs
  }

  get isRunning(): boolean {
    return this.running
  }

  /**
   * Whether `stop()` was called, after which no more sends should start. Unlike `!isRunning`, it's false before the
   * first `start()`.
   */
  get isStopping(): boolean {
    return this.stopping
  }

  get isPaused(): boolean {
    return this.paused
  }

  /**
   * Whether it's paused because messages failed to send, so only one that's sent shows that sending works again
   */
  get isPausedBySends(): boolean {
    return this.paused && !this.pausedByClaim
  }

  /**
   * When it last paused
   */
  get pausedSince(): Date {
    return new Date(this.pausedAt)
  }

  /**
   * Checks the store straight away, then each time it's due. Does nothing if it's already running.
   */
  start(): void {
    if (this.running) {
      return
    }
    this.running = true
    this.stopping = false
    this.claims.reset()
    this.loop = this.run()
  }

  /**
   * Stops checking the store, and waits for a check in progress
   */
  async stop(): Promise<void> {
    this.running = false
    this.stopping = true
    this.wake?.()
    await this.loop
    this.loop = undefined
  }

  /**
   * Checks the store once a message is due, if that's before the next check. Does nothing while paused.
   * @param dueAt when the message is due
   */
  scheduled(dueAt: Date): void {
    if (!this.running || this.paused) {
      return
    }
    const dueAtMs = dueAt.getTime()
    if (this.wake) {
      if (dueAtMs < this.wakeAt) {
        this.setWakeTimer(dueAtMs)
      }
    } else {
      // The store is being checked, so the wait after that ends for this message
      this.earliestScheduledAt = Math.min(this.earliestScheduledAt, dueAtMs)
    }
  }

  /**
   * Claims messages from the store. It pauses if that fails, for longer each time, and the next claim that works ends
   * that pause, even if nothing is due. A pause because of failed sends goes on.
   * @returns the claimed messages, or `undefined` if the store failed
   */
  async claim(
    claimMessages: () => Promise<OutgoingMessage[]>
  ): Promise<OutgoingMessage[] | undefined> {
    let claimed: OutgoingMessage[]
    try {
      claimed = await this.claims.track(claimMessages)
    } catch (error) {
      if (this.paused) {
        this.logWhilePaused(`Failed to claim ${this.sendsKind} again`, {
          error: serializeError(error)
        })
        this.pauseLonger()
      } else {
        this.pause(
          `Paused sending ${this.sendsKind}, because they could not be claimed from the store. Nothing is dropped: sending resumes once the store can be read.`,
          error
        )
        this.pausedByClaim = true
      }
      return undefined
    }
    if (this.pausedByClaim) {
      this.resume()
    }
    return claimed
  }

  /**
   * Starts a pause, and logs why. What fails while it's paused is logged with `logWhilePaused()`.
   * @param warning the message to log
   * @param outgoingMessage the message that failed to send, if one did
   */
  pause(
    warning: string,
    error: unknown,
    outgoingMessage?: OutgoingMessage
  ): void {
    this.paused = true
    this.pausedAt = Date.now()
    this.pauseMs = this.options.pauseMs
    // Failures while it's paused are throttled from here, so this warning isn't followed straight away by another log
    this.lastErrorLoggedAt = Date.now()
    this.errorsSinceLastLog = 0
    this.logger.warn(warning, {
      messageId: outgoingMessage?.id,
      attempts: outgoingMessage?.attempts,
      probeInMs: this.pauseMs,
      error: serializeError(error)
    })
  }

  /**
   * Doubles the wait for the next check while it's paused, up to `maxPauseMs`
   */
  pauseLonger(): void {
    this.pauseMs = Math.min(this.pauseMs * 2, this.options.maxPauseMs)
  }

  /**
   * Ends the pause
   */
  resume(): void {
    this.paused = false
    this.pausedByClaim = false
    this.logger.info(`Resumed sending ${this.sendsKind}`, {
      pausedForMs: Date.now() - this.pausedAt,
      failuresSinceLastLog: this.errorsSinceLastLog
    })
    this.pauseMs = this.options.pauseMs
    this.errorsSinceLastLog = 0
  }

  /**
   * Logs a failure while it's paused, at most once per `errorLogIntervalMs`
   */
  logWhilePaused(message: string, context: object): void {
    this.errorsSinceLastLog++
    const now = Date.now()
    if (now - this.lastErrorLoggedAt < this.options.errorLogIntervalMs) {
      return
    }
    this.logger.warn(`${message}, so sending ${this.sendsKind} stays paused`, {
      ...context,
      failuresSinceLastLog: this.errorsSinceLastLog,
      probeInMs: this.pauseMs
    })
    this.lastErrorLoggedAt = now
    this.errorsSinceLastLog = 0
  }

  private async run(): Promise<void> {
    while (this.running) {
      await this.dispatch()
      if (!this.running) {
        return
      }
      await this.waitForNextCheck()
    }
  }

  private async waitForNextCheck(): Promise<void> {
    const nextCheckAt = this.paused
      ? Date.now() + this.pauseMs
      : Math.min(
          Date.now() + this.options.pollIntervalMs,
          this.earliestScheduledAt
        )
    this.earliestScheduledAt = Infinity
    await new Promise<void>(resolve => {
      this.wake = () => {
        clearTimeout(this.wakeTimer)
        this.wakeTimer = undefined
        this.wake = undefined
        this.wakeAt = Infinity
        resolve()
      }
      this.setWakeTimer(nextCheckAt)
    })
  }

  private setWakeTimer(wakeAt: number): void {
    clearTimeout(this.wakeTimer)
    this.wakeAt = wakeAt
    // A timer can fire a millisecond before the clock reaches its time, which would leave the message for the next poll
    this.wakeTimer = setTimeout(
      () => this.wake?.(),
      Math.max(0, wakeAt - Date.now() + 1)
    )
  }
}
