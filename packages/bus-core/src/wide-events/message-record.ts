import { FieldSet } from './field-set'
import { SentMessageSummary, SettledMessage } from './settled-message'

/**
 * How many of the messages that were sent are listed
 */
const MAX_SENT = 20

/**
 * What's noted about one attempt at handling a message until it's settled
 */
export class MessageRecord {
  readonly receivedAt = Date.now()
  readonly startedAt = performance.now()
  readonly fields = new FieldSet()
  readonly handlers: string[] = []
  readonly sent: SentMessageSummary[] = []
  sentCount = 0
  /**
   * Whether the inbox showed that it was handled before
   */
  isDuplicate = false
  /**
   * Why handling it failed
   */
  failure: { error: unknown } | undefined
  /**
   * What middleware wants called once it's settled
   */
  readonly listeners: ((message: SettledMessage) => unknown)[] = []

  /**
   * @param endpoint the `endpointName` of the bus' transport
   * @param isWideEvent whether to report it as a wide event, rather than only to middleware
   */
  constructor(
    readonly endpoint: string,
    readonly isWideEvent: boolean
  ) {}

  addSent(sent: SentMessageSummary): void {
    this.sentCount++
    if (this.sent.length < MAX_SENT) {
      this.sent.push(sent)
    }
  }
}
