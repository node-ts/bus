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

  /**
   * @param intervalMs the least time between logs
   * @param write writes the log
   */
  constructor(
    private readonly intervalMs: number,
    private readonly write: (
      context: FailureLogContext,
      outgoingMessage: OutgoingMessage
    ) => void
  ) {}

  /**
   * Counts a failure, and logs it if none was logged in the last interval
   */
  failed(error: unknown, outgoingMessage: OutgoingMessage): void {
    this.failuresSinceLastLog++
    const now = Date.now()
    if (now - this.lastLoggedAt < this.intervalMs) {
      return
    }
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
    this.lastLoggedAt = now
    this.failuresSinceLastLog = 0
  }
}
