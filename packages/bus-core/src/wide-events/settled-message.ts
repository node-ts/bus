import { MessageFailureError } from '../recoverability'
import { Milliseconds } from '../util'
import { MessageOutcome } from './message-outcome'
import { RecordedFieldValue } from './wide-event-fields'

/**
 * A message that was sent while another was handled
 */
export interface SentMessageSummary {
  /**
   * Whether it was sent, published or a reply
   */
  readonly kind: 'send' | 'publish' | 'reply'

  /**
   * Its `$name`
   */
  readonly messageName: string

  /**
   * Its `messageId`
   */
  readonly messageId?: string | undefined
}

/**
 * An error, without its stack
 */
export type ErrorSummary = Pick<MessageFailureError, 'name' | 'message'>

/**
 * What the bus knows about one attempt at handling a message, once it's settled. JSON can hold all of it. It never holds
 * the message's body, attributes or return address, or workflow state.
 */
export interface SettledMessage {
  /**
   * How the attempt ended
   */
  readonly outcome: MessageOutcome

  /**
   * The message's `$name`. A message that can't be read has none.
   */
  readonly messageName?: string | undefined

  /**
   * The message's `messageId`
   */
  readonly messageId?: string | undefined

  /**
   * The message's `correlationId`, which every message it led to shares
   */
  readonly correlationId?: string | undefined

  /**
   * The `endpointName` of the bus' transport, which is the queue of the service
   */
  readonly endpoint: string

  /**
   * The names of the handlers and workflows that were called. It's empty if there are none, or they were skipped.
   */
  readonly handlers: string[]

  /**
   * Which attempt this was, from 1
   */
  readonly attempt: number

  /**
   * How many deliveries in a row, before this one, ended without the message being settled, such as because the process was
   * killed. Left out if there were none, or the transport can't tell.
   */
  readonly abandonedDeliveries?: number | undefined

  /**
   * When the bus received the message, as an ISO 8601 timestamp
   */
  readonly receivedAt: string

  /**
   * From when the message was sent until the bus received it. For a retry, that includes the earlier attempts, and for a
   * message sent with `deliverAfter` or `deliverAt`, the time until it was due. It's as accurate as the clocks of the two hosts
   * agree. Left out if the message doesn't say when it was sent.
   */
  readonly queueTimeMs?: Milliseconds | undefined

  /**
   * From when the bus received the message until it was settled
   */
  readonly durationMs: Milliseconds

  /**
   * How long until a message that's retried is delivered again. Left out if that isn't up to the bus.
   */
  readonly retryDelayMs?: Milliseconds | undefined

  /**
   * Why handling the message failed. When one handler failed, it's that handler's error. The bus' own errors don't quote
   * messages, but those of your code, or of a library it uses, can hold anything.
   */
  readonly error?: ErrorSummary | undefined

  /**
   * Why the message couldn't be settled, when the outcome is `settlement-failed`
   */
  readonly settlementError?: ErrorSummary | undefined

  /**
   * `true` if `ctx.signal` was aborted because the message's lease had ended or was about to, so it may have been delivered
   * again meanwhile, whatever the outcome says
   */
  readonly leaseEnded?: boolean | undefined

  /**
   * `true` if the bus was running out of time to shut down
   */
  readonly shuttingDown?: boolean | undefined

  /**
   * The first 20 messages that were sent while it was handled. They're those that the transport accepted, that were stored to
   * send later, or, with `withOutbox()`, that were committed. Those of a failed attempt that were dropped aren't in it.
   */
  readonly sent: SentMessageSummary[]

  /**
   * How many messages were sent, including those that `sent` leaves out
   */
  readonly sentCount: number

  /**
   * What handlers and middleware added with `ctx.addWideEventFields()`, even if the attempt failed
   */
  readonly fields: Record<string, RecordedFieldValue>

  /**
   * How many times a field was left out because there were 50 already. Left out if none was.
   */
  readonly droppedFields?: number | undefined
}
