import { Logger } from '../logger'
import { OutboxedMessage } from '../outbox/outboxed-message'
import { MessageFailure } from '../recoverability'
import { describeError } from '../recoverability/describe-error'
import { MessageLeaseEnded } from '../recoverability/error'
import { BusShuttingDown } from '../service-bus/error'
import { TransportMessage } from '../transport'
import { Milliseconds, serializeError } from '../util'
import { isInstanceOf } from '../util/error-text'
import { truncateText } from '../util/truncate-text'
import { MessageOutcome } from './message-outcome'
import { MessageRecord } from './message-record'
import { ErrorSummary, SettledMessage } from './settled-message'
import { TelemetryFields } from './telemetry-fields'
import { WideEventReporter, WideEventsOptions } from './wide-events-options'

/**
 * Names and ids come from whoever sent the message, so they can be anything
 */
const MAX_ID_LENGTH = 1_000

/**
 * The least time between two logs about functions that throw, which could otherwise be one for each message
 */
const LOG_INTERVAL_MS: Milliseconds = 60_000

/**
 * What was done with a message
 */
export interface SettledAs {
  outcome: MessageOutcome
  retryDelayMs?: Milliseconds | undefined
  /**
   * What settling it threw, if the outcome is that it failed
   */
  settlementError?: { error: unknown } | undefined
  /**
   * Why `ctx.signal` was aborted, if it was
   */
  abortReason?: unknown
}

const describe = (error: unknown): ErrorSummary => {
  // Without its stack, which is in the logs and would be most of the event
  const { name, message } = describeError(error)
  return { name, message }
}

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? truncateText(value, MAX_ID_LENGTH) : undefined

const queueTimeOf = (
  sentAt: unknown,
  receivedAt: number
): Milliseconds | undefined => {
  const sentAtMs = typeof sentAt === 'string' ? Date.parse(sentAt) : NaN
  // Clocks on different hosts can disagree, which mustn't give a negative time
  return Number.isNaN(sentAtMs) ? undefined : Math.max(0, receivedAt - sentAtMs)
}

/**
 * Leaves out what isn't known, so that it takes no room in a log
 */
const withoutUndefined = <T extends object>(from: T): T =>
  Object.fromEntries(
    Object.entries(from).filter(([, value]) => value !== undefined)
  ) as T

/**
 * Which message and attempt it was, and why it failed if that isn't in the record
 */
type MessageIdentity = Pick<
  SettledMessage,
  | 'messageName'
  | 'messageId'
  | 'correlationId'
  | 'attempt'
  | 'abandonedDeliveries'
  | 'queueTimeMs'
  | 'error'
>

const durationOf = ({ startedAt }: MessageRecord): Milliseconds =>
  // Rounded to microseconds
  Math.round((performance.now() - startedAt) * 1_000) / 1_000

/**
 * @returns a new object that shares nothing with the record
 */
const toSettledMessage = (
  record: MessageRecord,
  { outcome, retryDelayMs, settlementError, abortReason }: SettledAs,
  durationMs: Milliseconds,
  identity: MessageIdentity
): SettledMessage =>
  withoutUndefined({
    outcome:
      outcome === MessageOutcome.Handled && record.isDuplicate
        ? MessageOutcome.Duplicate
        : outcome,
    endpoint: record.endpoint,
    handlers: [...record.handlers],
    receivedAt: new Date(record.receivedAt).toISOString(),
    durationMs,
    retryDelayMs,
    ...identity,
    error: identity.error ?? (record.failure && describe(record.failure.error)),
    settlementError: settlementError && describe(settlementError.error),
    leaseEnded: isInstanceOf(abortReason, MessageLeaseEnded) || undefined,
    shuttingDown: isInstanceOf(abortReason, BusShuttingDown) || undefined,
    sent: record.sent.map(sent => ({ ...sent })),
    sentCount: record.sentCount,
    fields: record.fields.toObject(),
    droppedFields: record.fields.dropped || undefined
  })

/**
 * Notes what happens to each message while it's handled, and once it's settled, reports that to `withWideEvents()` and to
 * the middleware that asked for it. Each attempt is reported exactly once. When neither wants it, nothing is noted.
 */
export class SettledMessageReporter {
  /**
   * The messages being handled, with what's noted about those that someone wants to know about
   */
  private readonly records = new Map<
    TransportMessage<unknown>,
    MessageRecord | undefined
  >()
  private lastLoggedAt = -Infinity
  private failuresSinceLastLog = 0

  /**
   * @param wideEvents what was passed to `withWideEvents()`, if it was called
   */
  constructor(
    private readonly wideEvents:
      { report: WideEventReporter; options: WideEventsOptions } | undefined,
    private readonly endpointName: string,
    private readonly logger: Logger
  ) {}

  /**
   * Begins an attempt, which ends with `settled()` or `giveUp()`
   */
  received(message: TransportMessage<unknown>): void {
    this.records.set(
      message,
      this.wideEvents ? new MessageRecord(this.endpointName, true) : undefined
    )
  }

  /**
   * Has a listener called once a message is settled. Does nothing if it already is.
   */
  onSettled(
    message: TransportMessage<unknown>,
    listener: (message: SettledMessage) => unknown
  ): void {
    if (!this.records.has(message)) {
      return
    }
    const record =
      this.records.get(message) ?? new MessageRecord(this.endpointName, false)
    this.records.set(message, record)
    record.listeners.push(listener)
  }

  addFields(message: TransportMessage<unknown>, fields: TelemetryFields): void {
    this.records.get(message)?.fields.add(fields)
  }

  handlerCalled(message: TransportMessage<unknown>, handlerName: string): void {
    this.records.get(message)?.handlers.push(handlerName)
  }

  skippedAsDuplicate(message: TransportMessage<unknown>): void {
    const record = this.records.get(message)
    if (record) {
      record.isDuplicate = true
    }
  }

  /**
   * Notes why handling a message failed, before it's settled, since that can fail too
   */
  failed(message: TransportMessage<unknown>, error: unknown): void {
    const record = this.records.get(message)
    if (record) {
      record.failure = { error }
    }
  }

  /**
   * Follows a message that's being sent, and notes it once it's been handed on
   * @param message the message being handled, if there is one
   * @param outgoing the message as it's sent, which middleware can no longer change
   */
  sending(
    message: TransportMessage<unknown> | undefined,
    outgoing: OutboxedMessage
  ): void {
    const record = message && this.records.get(message)
    if (!record) {
      return
    }
    const sent = withoutUndefined({
      kind: outgoing.kind,
      messageName: outgoing.message.$name,
      messageId: textOf(outgoing.attributes.messageId)
    })
    void outgoing.settle.promise.then(
      () => record.addSent(sent),
      // One that wasn't sent isn't listed, and whoever sent it knows why
      () => undefined
    )
  }

  /**
   * Reports an attempt, unless it was reported when the bus gave up on it
   */
  settled(message: TransportMessage<unknown>, settledAs: SettledAs): void {
    const record = this.records.get(message)
    this.records.delete(message)
    if (record) {
      this.report(record, message, settledAs)
    }
  }

  /**
   * Reports every message that's still being handled, once the bus stops waiting for them: the process may end before
   * they do
   */
  giveUp(): void {
    for (const [message, record] of [...this.records]) {
      // Still being handled, so middleware that has yet to run may ask about it
      this.records.set(message, undefined)
      if (record) {
        this.report(record, message, {
          outcome: MessageOutcome.Abandoned,
          abortReason: new BusShuttingDown()
        })
      }
    }
  }

  /**
   * Reports a message that the transport couldn't read, so that it never got to the bus
   * @param failure what it's dead-lettered with
   * @param deadLettered settles once it has been, or couldn't be. The transport handles its rejection.
   */
  unreadable(failure: MessageFailure, deadLettered: Promise<unknown>): void {
    if (!this.wideEvents) {
      return
    }
    const record = new MessageRecord(this.endpointName, true)
    const report = (settledAs: SettledAs) =>
      this.reportWideEvent(record, settledAs, () => ({
        messageId: textOf(failure.messageId),
        attempt: failure.failedAttempts,
        error: { name: failure.error.name, message: failure.error.message }
      }))
    void deadLettered.then(
      () => report({ outcome: MessageOutcome.DeadLettered }),
      (error: unknown) =>
        report({
          outcome: MessageOutcome.SettlementFailed,
          settlementError: { error }
        })
    )
  }

  private report(
    record: MessageRecord,
    { domainMessage, attributes, ...message }: TransportMessage<unknown>,
    settledAs: SettledAs
  ): void {
    const identify = (): MessageIdentity => ({
      // One that can't be read only has a placeholder
      messageName: message.readError
        ? undefined
        : textOf(domainMessage?.$name as unknown),
      messageId: textOf(attributes.messageId),
      correlationId: textOf(attributes.correlationId),
      // A transport or receiver written before failedAttempts existed may not set it
      attempt: ((message.failedAttempts as number | undefined) ?? 0) + 1,
      abandonedDeliveries: message.abandonedDeliveries || undefined,
      queueTimeMs: queueTimeOf(attributes.sentAt, record.receivedAt)
    })
    const durationMs = durationOf(record)
    record.listeners.forEach(listener =>
      this.call('onSettled()', () =>
        // Each gets an object of its own, since a logger may change what it's given, such as to redact it
        listener(toSettledMessage(record, settledAs, durationMs, identify()))
      )
    )
    if (record.isWideEvent) {
      this.reportWideEvent(record, settledAs, identify, durationMs)
    }
  }

  /**
   * Reports an attempt to the function given to `withWideEvents()`, unless it's a success that isn't in the sample
   */
  private reportWideEvent(
    record: MessageRecord,
    settledAs: SettledAs,
    identify: () => MessageIdentity,
    durationMs = durationOf(record)
  ): void {
    const { report, options } = this.wideEvents!
    const { sampleSuccesses = 1, slowerThanMs = Infinity } = options
    const isSampled =
      settledAs.outcome === MessageOutcome.Handled && durationMs <= slowerThanMs
    const sampleRate = isSampled ? sampleSuccesses : 1
    if (sampleRate < 1 && Math.random() >= sampleRate) {
      return
    }
    this.call('withWideEvents()', () =>
      report({
        ...toSettledMessage(record, settledAs, durationMs, identify()),
        sampleRate
      })
    )
  }

  /**
   * Calls a function of the user's, which can't fail or hold up anything
   */
  private call(givenTo: string, userFunction: () => unknown): void {
    try {
      const result = userFunction()
      if (typeof result === 'object' && result !== null) {
        // Not waited for, as it may never settle
        void Promise.resolve(result).catch((error: unknown) =>
          this.logFailure(givenTo, error)
        )
      }
    } catch (error) {
      this.logFailure(givenTo, error)
    }
  }

  private logFailure(givenTo: string, error: unknown): void {
    this.failuresSinceLastLog++
    const now = performance.now()
    if (now - this.lastLoggedAt < LOG_INTERVAL_MS) {
      return
    }
    this.logger.error(
      `The function given to ${givenTo} failed, so it may have missed a message. The message itself isn't affected. This is logged once a minute at most.`,
      {
        failuresSinceLastLog: this.failuresSinceLastLog,
        error: serializeError(error)
      }
    )
    this.lastLoggedAt = now
    this.failuresSinceLastLog = 0
  }
}
