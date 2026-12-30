import { Logger } from '../logger'
import { describeError } from '../recoverability/describe-error'
import {
  EndpointNotFound,
  MessageNotSendable,
  ReturnAddressInvalid
} from '../transport/error'
import { isInstanceOf } from '../util/error-text'
import { FailureLog } from './failure-log'
import { OutgoingMessage } from './outgoing-message'
import type {
  OutgoingMessageRefusal,
  OutgoingMessageRefusalError
} from './outgoing-message-refusal'
import type { ParkingStore } from './parking-store'

/**
 * The errors with which a transport says that the message itself, or its address, is at fault. Nothing else counts as a
 * refusal: a timeout, a refused connection, a missing topic or an error the bus doesn't know can all end by themselves
 * or be fixed for every message at once, and a message that's parked meanwhile would wait for an operator.
 */
const REFUSALS = [EndpointNotFound, MessageNotSendable, ReturnAddressInvalid]

const isRefusal = (error: unknown): boolean =>
  REFUSALS.some(refusal => isInstanceOf(error, refusal))

interface Refused {
  outgoingMessage: OutgoingMessage
  error: OutgoingMessageRefusalError
}

/**
 * Counts in the store how often the transport refuses each stored message, which parks it at the limit. The count is
 * kept there, so every process that sends from the store adds to it.
 *
 * Only one write runs at a time, with everything refused since the last. One that fails isn't tried again, since it may
 * have been applied. That only means a refusal isn't counted, and the message is refused again later.
 */
export class RefusalRecorder {
  private notRecorded: Refused[] = []
  private recording: Promise<void> | undefined
  private readonly parked: FailureLog
  private readonly failedToRecord: FailureLog

  /**
   * @param parkAfterRefusals how many refusals park a message
   * @param logger the logger of the bus that sends the messages
   * @param logIntervalMs the least time between two logs of parked messages, and between two of writes that failed
   */
  constructor(
    private readonly store: Pick<ParkingStore, 'recordRefusedOutgoingMessages'>,
    private readonly parkAfterRefusals: number,
    logger: Logger,
    logIntervalMs: number
  ) {
    this.parked = new FailureLog(
      logIntervalMs,
      ({ failuresSinceLastLog, ...context }, { kind }) =>
        logger.error(
          "Parked stored messages, because the transport kept refusing them. They're kept, but not sent until they're replayed. This is the latest one. Run `bus failed list <module> --source stored` from @node-ts/bus-cli to see them all, fix what the error says, and then run `bus failed replay`, or `bus failed remove` for those that aren't needed any more.",
          {
            parkedSinceLastLog: failuresSinceLastLog,
            ...context,
            kind,
            parkAfterRefusals
          }
        )
    )
    this.failedToRecord = new FailureLog(logIntervalMs, context =>
      logger.warn(
        "Failed to count that the transport refused stored messages, so they aren't parked yet. They're kept, and each is retried when its lease ends. This is the latest one.",
        context
      )
    )
  }

  /**
   * Counts a try to send a claimed message that failed, if the transport refused the message. It never throws, and
   * doesn't wait for the store.
   */
  failed(error: unknown, outgoingMessage: OutgoingMessage): void {
    if (!isRefusal(error)) {
      return
    }
    const { name, message } = describeError(error)
    this.notRecorded.push({ outgoingMessage, error: { name, message } })
    this.recording ??= this.recordAll()
  }

  /**
   * Waits for every refusal counted so far to be recorded
   */
  async finish(): Promise<void> {
    await this.recording
  }

  private async recordAll(): Promise<void> {
    while (this.notRecorded.length > 0) {
      const refused = this.notRecorded
      this.notRecorded = []
      await this.record(refused)
    }
    this.recording = undefined
  }

  private async record(refused: Refused[]): Promise<void> {
    try {
      const parkedIds = new Set(
        await this.store.recordRefusedOutgoingMessages(
          refused.map(({ outgoingMessage, error }): OutgoingMessageRefusal => ({
            id: outgoingMessage.id,
            attempts: outgoingMessage.attempts ?? 1,
            error
          })),
          this.parkAfterRefusals
        )
      )
      refused
        .filter(({ outgoingMessage }) => parkedIds.has(outgoingMessage.id))
        .forEach(({ outgoingMessage, error }) =>
          this.parked.failed(error, outgoingMessage)
        )
    } catch (error) {
      refused.forEach(({ outgoingMessage }) =>
        this.failedToRecord.failed(error, outgoingMessage)
      )
    }
  }
}
