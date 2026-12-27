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
