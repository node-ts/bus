import type { Persistence } from '../workflow/persistence'
import { OutgoingMessage } from './outgoing-message'

/**
 * Sends one kind of message in a store once it's due. Each started bus runs two on the same store: a
 * `ScheduledMessageDispatcher` for sends and publishes, and a `ReplyDispatcher` for replies. Each only claims its own
 * kind, so replies to addresses that don't work never hold up, or pause, anything else.
 *
 * Messages are claimed with a lease, so several processes that share a store send each message once. A message is
 * only ever deleted once it's sent, even if that's after its send timed out, so delivery is at least once and nothing
 * is dropped.
 */
export interface OutgoingMessageDispatcher {
  /**
   * Whether sending is paused because a send or a read of the store failed
   */
  readonly paused: boolean
  /**
   * Starts checking the store for due messages. Does nothing if it's already running.
   */
  start(): void
  /**
   * Stops checking the store, and waits for every send that's started to finish. A send that already timed out is
   * waited for for up to another `sendTimeoutMs`.
   */
  stop(): Promise<void>
  /**
   * Tells the dispatcher this process stored a message, so that it's sent when it's due rather than on the next
   * check of the store. Does nothing while sending is paused.
   * @param dueAt when the stored message is due
   */
  scheduled(dueAt: Date): void
  /**
   * Checks the store once and sends the messages that are due. It never throws.
   */
  dispatchDueMessages(): Promise<void>
}

/**
 * How the dispatcher paces itself. Every bus uses the defaults; tests shorten them.
 */
export interface OutgoingMessageDispatcherOptions {
  /**
   * How often the store is checked for messages that are due
   */
  pollIntervalMs: number
  /**
   * How long a message claimed for the first time is held for this dispatcher. Each later claim holds it for this
   * times the number of times it's been claimed, up to `maxLeaseMs`, so a message the broker keeps rejecting is
   * retried less often without holding up the others.
   */
  leaseMs: number
  /**
   * The longest a claimed message is held, which is the longest a message the broker rejects waits between tries
   */
  maxLeaseMs: number
  /**
   * The most messages claimed at a time
   */
  claimLimit: number
  /**
   * How long one send may take before it counts as failed. A claimed message is only sent while at least this long
   * is left on its lease, so a slow or hung send can't outlive the lease and be sent by another process too.
   */
  sendTimeoutMs: number
  /**
   * How long sending is paused after a send or a read of the store fails, before one due message is sent to see if
   * the broker and store are working again. It doubles after each probe that fails, up to `maxPauseMs`.
   */
  pauseMs: number
  /**
   * The longest sending is paused between probes
   */
  maxPauseMs: number
  /**
   * How often a probe that fails is logged while sending stays paused
   */
  errorLogIntervalMs: number
}

export const DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS: OutgoingMessageDispatcherOptions =
  Object.freeze({
    pollIntervalMs: 1_000,
    leaseMs: 30_000,
    maxLeaseMs: 5 * 60_000,
    claimLimit: 100,
    sendTimeoutMs: 10_000,
    pauseMs: 1_000,
    maxPauseMs: 60_000,
    errorLogIntervalMs: 60_000
  })

/**
 * A persistence that stores messages to send later
 */
export type OutgoingMessageStore = Required<
  Pick<
    Persistence,
    | 'storeOutgoingMessages'
    | 'claimDueOutgoingMessages'
    | 'deleteOutgoingMessages'
    | 'releaseOutgoingMessages'
  >
>

/**
 * Sends one stored message on the transport
 * @param outgoingMessage the message to send
 * @param timeoutMs how long the dispatcher waits for it, after which the message is sent again later
 */
export type OutgoingMessageSender = (
  outgoingMessage: OutgoingMessage,
  timeoutMs: number
) => Promise<void>

/**
 * Whether a persistence can store messages to send later
 */
export const isOutgoingMessageStore = (
  persistence: Persistence
): persistence is Persistence & OutgoingMessageStore =>
  typeof persistence.storeOutgoingMessages === 'function' &&
  typeof persistence.claimDueOutgoingMessages === 'function' &&
  typeof persistence.deleteOutgoingMessages === 'function' &&
  typeof persistence.releaseOutgoingMessages === 'function'
