import { Logger } from '../logger'
import {
  EndpointNotFound,
  MessageNotSendable,
  ReturnAddressInvalid
} from '../transport/error'
import { isInstanceOf } from '../util/error-text'
import { FailureLog } from './failure-log'
import { OutgoingMessage } from './outgoing-message'
import type { OutgoingMessageRefusalError } from './outgoing-message-refusal'
import type { ParkingStore } from './parking-store'

/**
 * The errors with which a transport says that the message itself, or its address, is at fault, by the name they're stored
 * with. Nothing else counts as a refusal: a timeout, a refused connection, a missing topic or an error the bus doesn't
 * know can all end by themselves or be fixed for every message at once, and a message that's parked meanwhile would wait
 * for an operator.
 */
const REFUSALS = { EndpointNotFound, MessageNotSendable, ReturnAddressInvalid }

const MAX_MESSAGE_LENGTH = 1_000

/**
 * What an error code looks like, as opposed to a text that could quote the message
 */
const PLAIN_CODE = /^(?!Error$)[\w.-]{1,64}$/

/**
 * Describes a refusal to store and show to operators, or returns `undefined` for any other error. The text of a broker or
 * driver can quote what's in the message, so only its code is used, which is its name in some. Adapters of 2.0 put that
 * text in the `problem` of an error that has it as its `cause`.
 */
const describeRefusal = (
  error: unknown
): OutgoingMessageRefusalError | undefined => {
  const name = Object.entries(REFUSALS).find(([, type]) =>
    isInstanceOf(error, type)
  )?.[0]
  if (!name) {
    return undefined
  }
  let { message } = error as Error
  if (isInstanceOf(error, MessageNotSendable) && error.cause) {
    const cause = error.cause as { code?: unknown; name?: unknown }
    const code = [cause.code, cause.name].find(
      text => typeof text === 'string' && PLAIN_CODE.test(text)
    )
    message = `${error.transportName} can't send ${error.messageName}: its broker refused it${code ? ` (${String(code)})` : ''}`
  }
  return { name, message: message.slice(0, MAX_MESSAGE_LENGTH) }
}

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
  private hasGivenUp = false
  private readonly parked: FailureLog
  private readonly failedToRecord: FailureLog

  /**
   * @param parkAfterRefusals how many refusals park a message
   * @param logger the logger of the bus that sends the messages
   * @param logIntervalMs the least time between two logs of parked messages, and between two of writes that failed
   */
  constructor(
    private readonly store: ParkingStore,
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
        ),
      true
    )
    this.failedToRecord = new FailureLog(logIntervalMs, context =>
      logger.warn(
        "Failed to count that the transport refused stored messages. They're kept, and each is retried when its lease ends, unless it was parked before this failed. `bus failed list <module> --source stored` from @node-ts/bus-cli shows whether it was. This is the latest one.",
        context
      )
    )
  }

  /**
   * Counts a try to send a claimed message that failed, if the transport refused the message. It never throws, and
   * doesn't wait for the store.
   */
  failed(error: unknown, outgoingMessage: OutgoingMessage): void {
    const refusal = describeRefusal(error)
    if (!refusal || this.hasGivenUp) {
      return
    }
    this.notRecorded.push({ outgoingMessage, error: refusal })
    this.recording ??= this.recordAll()
  }

  /**
   * Waits for every refusal counted so far to be recorded, and logs the parked messages that weren't logged yet
   */
  async finish(): Promise<void> {
    await this.recording
    this.parked.flush()
  }

  /**
   * Writes nothing more, since the bus is disposed without waiting for it. What isn't counted by then is refused again
   * later.
   */
  giveUp(): void {
    this.hasGivenUp = true
  }

  private async recordAll(): Promise<void> {
    while (this.notRecorded.length > 0 && !this.hasGivenUp) {
      const refused = this.notRecorded
      this.notRecorded = []
      await this.record(refused)
    }
    this.recording = undefined
  }

  private async record(refused: Refused[]): Promise<void> {
    const claims = refused.map(
      ({ outgoingMessage: { id, attempts }, error }) => ({
        id,
        attempts: attempts ?? 1,
        error
      })
    )
    let failure: { error: unknown } | undefined
    let parkedIds: string[]
    // Awaited in a try, since a custom persistence may throw before it returns a promise
    try {
      parkedIds = await this.store.recordRefusedOutgoingMessages(
        claims,
        this.parkAfterRefusals
      )
    } catch (error) {
      failure = { error }
      parkedIds = await this.parkedAmong(claims.map(({ id }) => id))
    }
    const isParked = ({ outgoingMessage }: Refused) =>
      parkedIds.includes(outgoingMessage.id)
    const parked = refused.filter(isParked)
    const rest = refused.filter(refusal => !isParked(refusal))
    const latestParked = parked.at(-1)
    if (latestParked) {
      const { error, outgoingMessage } = latestParked
      this.parked.failed(error, outgoingMessage, parked.length)
    }
    const latest = rest.at(-1)
    if (failure && latest) {
      const { outgoingMessage } = latest
      this.failedToRecord.failed(failure.error, outgoingMessage, rest.length)
    }
  }

  /**
   * Which of the messages are parked, after recording their refusals failed. They may be, such as when only the store's
   * answer was lost, and nothing else would log those. It never throws.
   */
  private async parkedAmong(ids: string[]): Promise<string[]> {
    try {
      const parked = await this.store.listParkedOutgoingMessages({
        ids,
        limit: ids.length
      })
      return parked.map(({ id }) => id)
    } catch {
      return []
    }
  }
}
