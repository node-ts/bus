import { Message } from '@node-ts/bus-messages'
import { serializeError } from '../util'
import { OutgoingMessage } from './outgoing-message'

/**
 * What's logged about a message that failed to send
 */
export interface FailureLogContext {
  failuresSinceLastLog: number
  messageId: string
  messageName: string
  attempts: number | undefined
  error: unknown
}

/**
 * Logs one kind of failure to send at most once per interval, with how many there were since it was last logged and
 * the latest one, so whoever causes them can't flood the logs
 */
export class FailureLog {
  private lastLoggedAt = -Infinity
  private failuresSinceLastLog = 0
  private latest:
    { error: unknown; outgoingMessage: OutgoingMessage } | undefined
  private timer: NodeJS.Timeout | undefined

  /**
   * @param intervalMs the least time between logs
   * @param write writes the log
   * @param logsRest whether failures that were held back are logged once the interval ends, for those that don't
   * repeat. Call `flush()` to log them sooner. Otherwise they're counted in the next failure's log.
   */
  constructor(
    private readonly intervalMs: number,
    private readonly write: (
      context: FailureLogContext,
      outgoingMessage: OutgoingMessage
    ) => void,
    private readonly logsRest = false
  ) {}

  /**
   * Counts a failure, and logs it if none was logged in the last interval
   * @param count how many messages failed at once, of which this is the last
   */
  failed(error: unknown, outgoingMessage: OutgoingMessage, count = 1): void {
    this.failuresSinceLastLog += count
    this.latest = { error, outgoingMessage }
    const sinceLastLogMs = Date.now() - this.lastLoggedAt
    if (sinceLastLogMs >= this.intervalMs) {
      this.flush()
    } else if (this.logsRest) {
      this.timer ??= setTimeout(
        () => this.flush(),
        this.intervalMs - sinceLastLogMs
      ).unref()
    }
  }

  /**
   * Logs the failures that were held back, if there are any
   */
  flush(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.latest) {
      return
    }
    const { error, outgoingMessage } = this.latest
    this.write(
      {
        failuresSinceLastLog: this.failuresSinceLastLog,
        messageId: outgoingMessage.id,
        messageName: (outgoingMessage.message as Message).$name,
        attempts: outgoingMessage.attempts,
        error: serializeError(error)
      },
      outgoingMessage
    )
    this.lastLoggedAt = Date.now()
    this.failuresSinceLastLog = 0
    this.latest = undefined
  }
}
