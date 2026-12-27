import {
  EndpointNotFound,
  Logger,
  Milliseconds,
  serializeError
} from '@node-ts/bus-core'
import { ConfirmChannel, IllegalOperationError, Options } from 'amqplib'
import {
  RabbitMqMessageNotConfirmed,
  RabbitMqNotConfirmedReason,
  RabbitMqTopologyRefused
} from './error'
import { MAX_SENT_HEADERS, sizeOfHeaders } from './headers-size'
import { settleBy } from './settle-by'

/**
 * The broker's default exchange, which routes a message to the queue named by its routing key
 */
export const DEFAULT_EXCHANGE = ''

/**
 * The most messages that are sent but not confirmed yet. It bounds what a lost connection can repeat, and what amqplib
 * buffers.
 */
export const MAX_UNCONFIRMED = 256

/**
 * How many lost connections a message can be part of before it's a suspect
 */
const LOSSES_BEFORE_SUSPECT = 3
/**
 * How many times the connection can be lost while a message is alone before it's refused, when the broker gave no error
 */
const LOSSES_ALONE_BEFORE_REFUSED = 5
/**
 * How many times the broker can close the connection with an error while a message is alone before it's refused. Once
 * isn't enough, since something else on the connection can cause it.
 */
const ERRORS_ALONE_BEFORE_REFUSED = 2
/**
 * How long a message that's sent alone holds up the others. The broker closes the connection straight away for one it
 * objects to, so one it still hasn't answered went to a queue that isn't confirming anything.
 */
const ISOLATION_TIMEOUT_MS: Milliseconds = 3_000
/**
 * How many stored messages' blame is kept between attempts to send them
 */
const MAX_REMEMBERED = 1_000

const WAITING_WARNING_INTERVAL_MS: Milliseconds = 60_000

/**
 * The AMQP reply code of a channel the broker closed because an exchange doesn't exist
 */
const NOT_FOUND = 404

/**
 * How the broker words the error it closes a channel with when a message is too large
 */
const CONTENT_TOO_LARGE =
  /message size \d+ is larger than configured max size (\d+)/

/**
 * A message to send, or a copy of a received one
 */
export interface OutgoingRabbitMqMessage {
  /**
   * The `$name` of the message, for errors and logs. A copy of a message that couldn't be parsed has none.
   */
  messageName?: string
  /**
   * Whether it's a copy of a received message, for errors
   */
  isCopy?: boolean
  /**
   * Whether it's sent even if the topology may be missing, because the message would be lost otherwise
   */
  isLastResort?: boolean
  exchange: string
  routingKey: string
  content: Buffer
  options: Options.Publish
  /**
   * Declares or checks the exchange. Returns undefined when that isn't needed.
   * @param again whether to do it even if it was done before, because the broker says the exchange doesn't exist
   */
  ensureExchange?: (again: boolean) => Promise<void> | undefined
}

/**
 * Why the topology may be missing, so that RabbitMQ could confirm a message that needs it and then drop it
 */
export interface TopologyRefusal {
  queueName: string
  /**
   * Whether messages wait, because it may pass without anyone fixing it, such as while the node that has a queue is down.
   * Otherwise they're rejected.
   */
  isTemporary: boolean
  /**
   * The error RabbitMQ refused to declare it with, once it has
   */
  error?: Error & { code: number }
  /**
   * Whether messages are only rejected because the bus has stopped, so they can't wait any longer
   */
  hasStopped?: boolean
}

/**
 * - `copy`: of a received message, which is only acked once its copy is confirmed
 * - `stored`: a message the bus has stored, and sends again if this send fails, so it has a time limit
 * - `ordinary`: any other, which nothing else will send, so it waits for as long as it takes
 */
type SendKind = 'copy' | 'stored' | 'ordinary'

/**
 * What a message was part of, for finding one that the broker or the network always closes the connection for
 */
interface Blame {
  /**
   * The lost connections it was unconfirmed on
   */
  losses: number
  /**
   * Those where nothing else was unconfirmed
   */
  lossesAlone: number
  /**
   * Those of `lossesAlone` where the broker closed the connection with an error
   */
  errorsAlone: number
  /**
   * Whether it's sent on its own, since it may be why the channel or connection was closed
   */
  isSuspect: boolean
  /**
   * Whether it was cleared because another message to the same destination went unanswered. It's only done once, or a bad
   * message to such a destination would never be found.
   */
  wasCleared: boolean
}

const noBlame = (): Blame => ({
  losses: 0,
  lossesAlone: 0,
  errorsAlone: 0,
  isSuspect: false,
  wasCleared: false
})

interface Send {
  readonly kind: SendKind
  readonly message: OutgoingRabbitMqMessage
  readonly isNeeded: (() => boolean) | undefined
  readonly blame: Blame
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
  isSettled: boolean
  /**
   * Whether it was unconfirmed on a channel that closed, so a queue may have it already
   */
  wasLost: boolean
  /**
   * The same, for a lost connection. A message that the broker closes the channel for hasn't arrived, unless it was part
   * of one of these before.
   */
  wasLostWithConnection: boolean
  /**
   * Whether the broker left it unanswered for so long that it doesn't hold up the others, or take the blame with them
   */
  isUnanswered: boolean
  /**
   * Whether its exchange was checked again after the broker said it doesn't exist
   */
  wasRechecked: boolean
  isReturned: boolean
  /**
   * Ends a stored message's time limit
   */
  timeout?: NodeJS.Timeout
  /**
   * Ends the time a send gets after `stop()`
   */
  stopTimeout?: NodeJS.Timeout
}

/**
 * Sends that aren't written yet, in the order they were made for each kind
 */
class SendQueue {
  private readonly sends: Record<SendKind, Set<Send>> = {
    copy: new Set(),
    stored: new Set(),
    ordinary: new Set()
  }

  get size(): number {
    const { copy, stored, ordinary } = this.sends
    return copy.size + stored.size + ordinary.size
  }

  ofKind(kind: SendKind): Iterable<Send> {
    return this.sends[kind]
  }

  add(send: Send): void {
    this.sends[send.kind].add(send)
  }

  /**
   * Puts sends that were written before ahead of those that weren't
   */
  addFirst(sends: Send[]): void {
    for (const kind of ['copy', 'stored', 'ordinary'] as const) {
      const first = sends.filter(send => send.kind === kind)
      if (first.length) {
        this.sends[kind] = new Set([...first, ...this.sends[kind]])
      }
    }
  }

  delete(send: Send): void {
    this.sends[send.kind].delete(send)
  }

  has(send: Send): boolean {
    return this.sends[send.kind].has(send)
  }
}

/**
 * Identifies a mandatory message, since the broker returns one with its routing key and `messageId` but no delivery tag
 */
const toReturnKey = (routingKey: string, messageId: unknown): string =>
  `${routingKey}\0${typeof messageId === 'string' ? messageId : ''}`

const returnKeyOf = ({ message }: Send): string =>
  toReturnKey(message.routingKey, message.options.messageId)

const hasSameDestination = (a: Send, b: Send): boolean =>
  a.message.exchange === b.message.exchange &&
  a.message.routingKey === b.message.routingKey

/**
 * Sends messages on a confirm channel of its own, and settles each send once the broker confirms it has the message.
 *
 * If the channel or connection is lost first, what wasn't confirmed is sent again with the same `messageId`. If the
 * broker closed it with an error, any of those messages may be why, so they're sent one at a time to find the one it
 * objects to, and only that one is rejected.
 *
 * A send never resolves unless the broker confirmed it.
 */
export class RabbitMqPublisher {
  private readonly maxUnconfirmed: number
  private channel: ConfirmChannel | undefined
  private isOpening = false
  private isClosing = false
  private isConnectionBlocked = false
  /**
   * The error the broker is closing the connection with
   */
  private connectionError: Error | undefined
  /**
   * The largest content the broker accepts, once it has refused some, and the error it refused it with
   */
  private contentLimit: { bytes: number; error: Error } | undefined

  /**
   * Every send that hasn't resolved or rejected
   */
  private readonly unsettled = new Set<Send>()
  private readonly queue = new SendQueue()
  /**
   * The suspects that aren't written yet
   */
  private readonly suspectQueue = new SendQueue()
  /**
   * The suspects that haven't resolved or rejected. While there are any, sends are written one at a time.
   */
  private readonly suspects = new Set<Send>()
  /**
   * What was written on this channel and isn't confirmed yet
   */
  private readonly unconfirmed = new Set<Send>()
  /**
   * The same, for sends that were rejected without waiting for it
   */
  private readonly abandoned = new Set<Send>()
  /**
   * The unconfirmed mandatory messages, which the broker returns if their queue doesn't exist
   */
  private readonly returnable = new Map<string, Send>()
  /**
   * The blame of stored messages by `messageId`, until they're confirmed, so it isn't forgotten between attempts
   */
  private readonly remembered = new Map<string, Blame>()
  /**
   * Sends that wait for the broker to accept the topology. They're only held while there's a channel, and don't hold up
   * the others, even those that are suspects.
   */
  private readonly held = new Set<Send>()
  private readonly topologyRefusal: (
    message: OutgoingRabbitMqMessage
  ) => TopologyRefusal | undefined
  private hasPassedSuspect = false
  private isolationTimeout: NodeJS.Timeout | undefined

  /**
   * How long each send gets, once the bus is stopping
   */
  private stopLimit: Milliseconds | undefined
  private waitingWarning: NodeJS.Timeout | undefined
  /**
   * Resolved when what `close()` waits for may have happened
   */
  private changed = Promise.withResolvers<void>()

  /**
   * @param openChannel opens a channel, waiting for the connection to be back. It rejects once it can't be recovered.
   * @param logger the transport's logger
   * @param options how many messages can be unconfirmed at once, and why a message can't be sent yet, if it can't. That's
   * asked just before a message is written, and again after `topologyChanged()`.
   */
  constructor(
    private readonly openChannel: () => Promise<ConfirmChannel>,
    private readonly logger: Logger,
    options: {
      maxUnconfirmed?: number
      topologyRefusal?: (
        message: OutgoingRabbitMqMessage
      ) => TopologyRefusal | undefined
    } = {}
  ) {
    this.maxUnconfirmed = options.maxUnconfirmed ?? MAX_UNCONFIRMED
    this.topologyRefusal = options.topologyRefusal ?? (() => undefined)
  }

  /**
   * Whether the broker has stopped reading from the connection, because it's low on memory or disk
   */
  get isBlocked(): boolean {
    return this.isConnectionBlocked
  }

  /**
   * Sends a message, and resolves once the broker confirms it has it
   * @param message the message and where to send it
   * @param timeoutMs how long it may take in all. Without it, it waits for as long as it takes.
   * @throws RabbitMqMessageNotConfirmed if the broker refuses it, its time is up or the bus is disposed first
   * @throws EndpointNotFound if it's mandatory and its queue doesn't exist
   */
  async publish(
    message: OutgoingRabbitMqMessage,
    timeoutMs?: Milliseconds
  ): Promise<void> {
    const headersSize = sizeOfHeaders(message.options.headers ?? {})
    if (headersSize > MAX_SENT_HEADERS) {
      throw this.notConfirmed(
        message,
        RabbitMqNotConfirmedReason.Refused,
        false,
        new RangeError(
          `Its headers, with its attributes, take ${headersSize} bytes, and the most is ${MAX_SENT_HEADERS}`
        )
      )
    }
    return this.start(
      message,
      timeoutMs === undefined ? 'ordinary' : 'stored',
      timeoutMs
    )
  }

  /**
   * Sends a copy of a received message, ahead of other sends and with no time limit, since the original is safe until
   * it's acked
   * @param message the copy and where to send it
   * @param isNeeded whether the original can still be acked. Once it can't, the copy resolves without being sent, since
   * the broker delivers the original again.
   * @throws RabbitMqMessageNotConfirmed if the broker refuses it or the bus is disposed first
   * @throws EndpointNotFound if its queue doesn't exist
   */
  async publishCopy(
    message: OutgoingRabbitMqMessage,
    isNeeded: () => boolean
  ): Promise<void> {
    return this.start(message, 'copy', undefined, isNeeded)
  }

  /**
   * Limits how long each send that's waiting takes, and each one made later, or lifts that limit. When the time is up,
   * a stored message is rejected, since the bus sends it again later. Any other goes on waiting, with a warning, since
   * nothing else would send it.
   * @param timeoutMs the limit, when the bus stops, or undefined when it starts
   */
  limitSends(timeoutMs: Milliseconds | undefined): void {
    this.stopLimit = timeoutMs
    if (timeoutMs === undefined) {
      this.unsettled.forEach(send => clearTimeout(send.stopTimeout))
      this.stopWarning()
      return
    }
    this.unsettled.forEach(send => this.limitSend(send))
  }

  /**
   * How many sends wait for the broker to accept the topology
   */
  get heldCount(): number {
    return this.held.size
  }

  /**
   * Checks again whether the sends that wait for the topology can be sent
   */
  topologyChanged(): void {
    this.releaseHeld()
    this.pump()
  }

  /**
   * Holds back stored messages and copies while the broker isn't reading from the connection. It would still deliver
   * them once it does, as well as what the bus sends in their place.
   */
  setBlocked(isBlocked: boolean): void {
    this.isConnectionBlocked = isBlocked
    this.signalChange()
    this.pump()
  }

  /**
   * The broker closed the connection with an error. amqplib emits it just before the channels close.
   */
  connectionClosedByBroker(error: Error & { code: number }): void {
    this.connectionError = error
  }

  /**
   * The connection is gone, so its error isn't held against what's sent on the next one, and it's no longer blocked
   */
  connectionLost(): void {
    this.connectionError = undefined
    this.setBlocked(false)
  }

  /**
   * Writes what can still be written, rejects the rest, waits for the broker to confirm what it was sent, and closes
   * the channel.
   *
   * While the broker isn't reading from the connection, it waits for as long as that takes, with a warning, if there are
   * messages nothing else would send. Closing the connection would lose what the broker hasn't read yet.
   * @param timeoutMs how long to wait for the broker while it's reading
   * @returns when that time is up, as a timestamp in milliseconds
   */
  async close(timeoutMs: Milliseconds): Promise<number> {
    if (!this.isClosing) {
      // Nothing else will send these, and the broker may be about to take them
      for (const send of [...this.queue.ofKind('ordinary')]) {
        if (!this.channel || !this.write(send)) {
          break
        }
      }
      this.isClosing = true
    }
    this.endIsolationTimeout()
    for (const send of [...this.unsettled]) {
      if (!this.unconfirmed.has(send)) {
        this.rejectStopped(send)
      }
    }

    let deadline = Date.now() + timeoutMs
    while (
      this.isAnswerNeeded() &&
      (this.isConnectionBlocked || Date.now() < deadline)
    ) {
      if (this.isConnectionBlocked) {
        this.warnWaiting()
        await this.changed.promise
        deadline = Date.now() + timeoutMs
      } else {
        await settleBy(this.changed.promise, deadline)
      }
    }

    for (const send of [...this.unsettled]) {
      this.rejectStopped(send)
    }
    this.stopWarning()
    if (this.channel && !this.isConnectionBlocked) {
      // It fails if the channel is already closing
      await settleBy(
        this.channel.close().catch(() => undefined),
        deadline
      )
    }
    return deadline
  }

  private async start(
    message: OutgoingRabbitMqMessage,
    kind: SendKind,
    timeoutMs?: Milliseconds,
    isNeeded?: () => boolean
  ): Promise<void> {
    if (this.isClosing) {
      throw this.notConfirmed(
        message,
        RabbitMqNotConfirmedReason.Stopped,
        false
      )
    }
    return new Promise<void>((resolve, reject) => {
      const blame =
        kind === 'stored'
          ? this.remembered.get(message.options.messageId!)
          : undefined
      const send: Send = {
        kind,
        message,
        isNeeded,
        blame: blame ?? noBlame(),
        resolve,
        reject,
        isSettled: false,
        wasLost: false,
        wasLostWithConnection: false,
        isUnanswered: false,
        wasRechecked: false,
        isReturned: false
      }
      this.unsettled.add(send)
      if (send.blame.isSuspect) {
        this.suspects.add(send)
      }
      if (timeoutMs !== undefined) {
        send.timeout = setTimeout(() => {
          this.settle(
            send,
            this.notConfirmed(
              message,
              RabbitMqNotConfirmedReason.TimedOut,
              this.mayArrive(send)
            )
          )
          this.pump()
        }, timeoutMs)
      }
      if (this.stopLimit !== undefined) {
        this.limitSend(send)
      }

      const check = message.ensureExchange?.(false)
      if (check) {
        this.queueAfter(check, [send], waiting =>
          waiting.forEach(s => this.queueFor(s).add(s))
        )
      } else {
        this.queueFor(send).add(send)
        this.pump()
      }
    })
  }

  /**
   * Queues sends once their exchange is known to exist, or rejects them if it doesn't
   */
  private queueAfter(
    check: Promise<void>,
    sends: Send[],
    queue: (sends: Send[]) => void
  ): void {
    check
      .then(
        () => queue(sends.filter(send => !send.isSettled)),
        (error: unknown) => sends.forEach(send => this.settle(send, error))
      )
      .then(() => this.pump())
      .catch((error: unknown) =>
        this.logger.error('Could not send messages to RabbitMQ', {
          error: serializeError(error)
        })
      )
  }

  private queueFor(send: Send): SendQueue {
    return this.suspects.has(send) ? this.suspectQueue : this.queue
  }

  /**
   * Writes every send that can be written, or opens a channel to write them on
   */
  private pump(): void {
    if (this.isClosing) {
      return
    }
    if (!this.channel) {
      if (this.queue.size || this.suspectQueue.size) {
        void this.open()
      }
      return
    }
    let send = this.next()
    while (send && this.write(send)) {
      send = this.next()
    }
    this.limitIsolation()
  }

  /**
   * The send to write next, or undefined if none can be written yet
   */
  private next(): Send | undefined {
    if (this.suspects.size) {
      // Only a message that's alone can be blamed
      return this.awaitedWrites().length ? undefined : this.nextAlone()
    }
    const copy = this.firstWritable(this.queue, 'copy')
    if (copy || this.unconfirmed.size >= this.maxUnconfirmed) {
      return copy
    }
    return (
      this.firstWritable(this.queue, 'stored') ??
      this.firstWritable(this.queue, 'ordinary')
    )
  }

  /**
   * What was written and isn't answered, other than what has been for too long to be why a connection is closed
   */
  private awaitedWrites(): Send[] {
    return [...this.unconfirmed, ...this.abandoned].filter(
      send => !send.isUnanswered
    )
  }

  /**
   * Limits how long an unanswered message holds up the others while there are suspects. A queue that never confirms,
   * such as a quorum queue without a majority, would hold them up for good.
   */
  private limitIsolation(): void {
    if (this.isolationTimeout || !this.suspects.size) {
      return
    }
    const awaited = this.awaitedWrites()
    if (!awaited.length) {
      return
    }
    this.isolationTimeout = setTimeout(() => {
      this.isolationTimeout = undefined
      awaited.forEach(send => this.clearUnanswered(send))
      this.pump()
    }, ISOLATION_TIMEOUT_MS)
  }

  private endIsolationTimeout(): void {
    clearTimeout(this.isolationTimeout)
    this.isolationTimeout = undefined
  }

  private isDestinationUnanswered(send: Send): boolean {
    return [...this.unconfirmed, ...this.abandoned].some(
      other => other.isUnanswered && hasSameDestination(other, send)
    )
  }

  /**
   * Stops waiting for a message to be answered before sending others. Suspects with the same destination would go
   * unanswered too, so they're no longer sent alone.
   */
  private clearUnanswered(send: Send): void {
    send.isUnanswered = true
    Object.assign(send.blame, noBlame())
    this.suspects.delete(send)
    const waiting = [...this.suspects].filter(
      suspect =>
        this.suspectQueue.has(suspect) &&
        !suspect.blame.wasCleared &&
        hasSameDestination(suspect, send)
    )
    for (const suspect of waiting) {
      suspect.blame.isSuspect = false
      suspect.blame.wasCleared = true
      this.suspectQueue.delete(suspect)
      this.suspects.delete(suspect)
    }
    this.queue.addFirst(waiting)
  }

  /**
   * The next send while there are suspects. They go first, but a stored message has a time limit, so a new one can pass
   * the ordinary suspects. It's only every other time, or a steady stream of them would hold the suspects back for good.
   */
  private nextAlone(): Send | undefined {
    const urgent =
      this.firstWritable(this.suspectQueue, 'copy') ??
      this.firstWritable(this.suspectQueue, 'stored')
    if (urgent) {
      return urgent
    }
    const suspect = this.firstWritable(this.suspectQueue, 'ordinary')
    const stored = this.firstWritable(this.queue, 'stored')
    if (suspect && (!stored || this.hasPassedSuspect)) {
      this.hasPassedSuspect = false
      return suspect
    }
    this.hasPassedSuspect = !!suspect
    return (
      stored ??
      this.firstWritable(this.queue, 'copy') ??
      this.firstWritable(this.queue, 'ordinary')
    )
  }

  private firstWritable(queue: SendQueue, kind: SendKind): Send | undefined {
    if (this.isConnectionBlocked && kind !== 'ordinary') {
      return undefined
    }
    for (const send of queue.ofKind(kind)) {
      // A return could be matched to the wrong one of two messages with the same key
      if (
        !send.message.options.mandatory ||
        !this.returnable.has(returnKeyOf(send))
      ) {
        return send
      }
    }
    return undefined
  }

  /**
   * Writes a send to the channel, or settles it if it can't or needn't be sent
   * @returns false if the channel is closing. The send stays queued, and is written once there's another channel.
   */
  private write(send: Send): boolean {
    const { message } = send
    const channel = this.channel!
    if (send.isNeeded && !send.isNeeded()) {
      this.settle(send)
      return true
    }
    const refusal = this.topologyRefusal(message)
    if (refusal?.isTemporary) {
      this.hold(send)
      return true
    }
    if (refusal) {
      this.settle(
        send,
        new RabbitMqTopologyRefused(
          message.messageName,
          message.options.messageId,
          refusal.queueName,
          send.wasLost,
          refusal.error,
          refusal.hasStopped,
          message.isCopy
        )
      )
      return true
    }
    if (this.isTooLarge(send)) {
      this.settle(
        send,
        this.notConfirmed(
          message,
          RabbitMqNotConfirmedReason.Refused,
          send.wasLostWithConnection,
          this.contentLimit?.error
        )
      )
      return true
    }
    try {
      // It returns false when its buffer is full, which is bounded by the number of unconfirmed messages
      channel.publish(
        message.exchange,
        message.routingKey,
        message.content,
        message.options,
        (error: unknown) => this.answered(channel, send, error)
      )
    } catch (error) {
      if (error instanceof IllegalOperationError) {
        return false
      }
      // It can't be encoded, such as when its messageId is too long
      this.settle(send, error)
      return true
    }
    this.queue.delete(send)
    this.suspectQueue.delete(send)
    this.unconfirmed.add(send)
    send.isUnanswered =
      this.suspects.size > 0 &&
      !this.suspects.has(send) &&
      this.isDestinationUnanswered(send)
    send.isReturned = false
    this.endIsolationTimeout()
    if (message.options.mandatory && !this.returnable.has(returnKeyOf(send))) {
      this.returnable.set(returnKeyOf(send), send)
    }
    return true
  }

  private hold(send: Send): void {
    this.queue.delete(send)
    this.suspectQueue.delete(send)
    this.suspects.delete(send)
    this.held.add(send)
  }

  /**
   * Queues the sends that were held, ahead of those made since
   */
  private releaseHeld(): void {
    const sends = [...this.held]
    this.held.clear()
    for (const send of sends) {
      if (send.blame.isSuspect) {
        this.suspects.add(send)
      }
    }
    this.requeue(sends)
  }

  private isTooLarge({ message }: Send): boolean {
    return (
      this.contentLimit !== undefined &&
      message.content.length > this.contentLimit.bytes
    )
  }

  /**
   * The broker confirmed a message, or refused to keep it. amqplib treats an error thrown here as one of the channel.
   */
  private answered(channel: ConfirmChannel, send: Send, error: unknown): void {
    if (channel !== this.channel) {
      // amqplib fails what's unconfirmed when a channel closes, which closed() has already dealt with
      return
    }
    const { message } = send
    this.unconfirmed.delete(send)
    this.abandoned.delete(send)
    this.endIsolationTimeout()
    if (message.options.messageId) {
      this.remembered.delete(message.options.messageId)
    }
    if (this.returnable.get(returnKeyOf(send)) === send) {
      this.returnable.delete(returnKeyOf(send))
    }
    if (error) {
      this.settle(
        send,
        this.notConfirmed(
          message,
          RabbitMqNotConfirmedReason.Nacked,
          // The other queues bound to an exchange may have taken it
          !!message.exchange || send.wasLost,
          error
        )
      )
    } else if (send.isReturned) {
      this.settle(
        send,
        new EndpointNotFound(message.routingKey, 'RabbitMqTransport')
      )
    } else {
      this.settle(send)
    }
    this.signalChange()
    this.pump()
  }

  private async open(): Promise<void> {
    if (this.isOpening) {
      return
    }
    this.isOpening = true
    try {
      const channel = await this.openChannel()
      if (this.isClosing) {
        // The connection is closing too
        channel.close().catch(() => undefined)
        return
      }
      this.use(channel)
    } catch (error) {
      for (const send of [...this.unsettled]) {
        if (this.queueFor(send).has(send)) {
          this.settle(send, error)
        }
      }
    } finally {
      this.isOpening = false
    }
    this.pump()
  }

  private use(channel: ConfirmChannel): void {
    let channelError: (Error & { code: number }) | undefined
    channel.on('error', (error: Error & { code?: unknown }) => {
      // Only the broker's errors have a number. A reset socket's code is 'ECONNRESET'.
      if (typeof error.code === 'number') {
        channelError = error as Error & { code: number }
      }
      this.logger.warn(
        'RabbitMQ closed the channel that messages are sent on. Those it had not confirmed will be sent again',
        { error: serializeError(error) }
      )
    })
    channel.on('return', ({ fields, properties }) => {
      const send = this.returnable.get(
        toReturnKey(fields.routingKey, properties.messageId)
      )
      if (send) {
        send.isReturned = true
      }
    })
    // Before amqplib's own listener, which fails everything that's unconfirmed
    channel.prependListener('close', () => this.closed(channelError))
    this.channel = channel
  }

  /**
   * The channel closed, on its own or with the connection, so nothing that's unconfirmed on it will be
   * @param channelError the error the broker closed the channel with, if it closed only the channel
   */
  private closed(channelError: (Error & { code: number }) | undefined): void {
    const lost = [...this.unconfirmed]
    const awaited = this.awaitedWrites()
    // One that was unanswered for long is only to blame when nothing else was sent since
    const blamed = awaited.length ? awaited : [...lost, ...this.abandoned]
    const isAlone = blamed.length === 1
    const error = channelError ?? this.connectionError
    this.channel = undefined
    this.unconfirmed.clear()
    this.abandoned.clear()
    this.returnable.clear()
    this.endIsolationTimeout()
    for (const send of lost) {
      send.wasLost = true
      send.wasLostWithConnection ||= !channelError
    }
    if (this.isClosing) {
      lost.forEach(send => this.rejectStopped(send))
      this.signalChange()
      return
    }

    const contentLimit = CONTENT_TOO_LARGE.exec(channelError?.message ?? '')
    if (channelError && contentLimit) {
      this.contentLimit = {
        bytes: Number(contentLimit[1]),
        error: channelError
      }
    }

    const recheck =
      channelError?.code === NOT_FOUND
        ? lost.filter(
            ({ message, wasRechecked }) =>
              message.ensureExchange && !wasRechecked
          )
        : []
    for (const send of blamed.filter(s => !recheck.includes(s))) {
      this.blameSend(send, isAlone, channelError)
      if (send.isSettled) {
        continue
      }
      const { errorsAlone, lossesAlone, losses } = send.blame
      if (
        isAlone &&
        // One that's too large is refused before it's written again
        !this.isTooLarge(send) &&
        (channelError ||
          errorsAlone >= ERRORS_ALONE_BEFORE_REFUSED ||
          lossesAlone >= LOSSES_ALONE_BEFORE_REFUSED)
      ) {
        this.settle(
          send,
          this.notConfirmed(
            send.message,
            RabbitMqNotConfirmedReason.Refused,
            send.wasLostWithConnection,
            error
          )
        )
      } else if (error || losses >= LOSSES_BEFORE_SUSPECT) {
        send.blame.isSuspect = true
        this.suspects.add(send)
      }
    }

    // Before those that were written, so that they're queued after them
    this.releaseHeld()
    this.requeue(lost.filter(s => !recheck.includes(s)))
    for (const sends of Map.groupBy(
      recheck,
      ({ message }) => message.exchange
    ).values()) {
      this.checkAgain(sends)
    }
    // The connection's own events follow this one
    setImmediate(() => this.pump())
  }

  /**
   * Counts a lost channel or connection against a message that was unconfirmed on it
   */
  private blameSend(
    send: Send,
    isAlone: boolean,
    channelError: Error | undefined
  ): void {
    const { blame, message } = send
    if (!channelError) {
      blame.losses++
      if (isAlone) {
        blame.lossesAlone++
        blame.errorsAlone += this.connectionError ? 1 : 0
      }
    }
    if (send.kind !== 'stored' || !message.options.messageId) {
      return
    }
    this.remembered.delete(message.options.messageId)
    this.remembered.set(message.options.messageId, blame)
    if (this.remembered.size > MAX_REMEMBERED) {
      const [oldest] = this.remembered.keys()
      this.remembered.delete(oldest)
    }
  }

  /**
   * Checks or declares the exchange of messages again, after the broker said it doesn't exist, before sending them again
   */
  private checkAgain(sends: Send[]): void {
    sends.forEach(send => (send.wasRechecked = true))
    const check = sends[0].message.ensureExchange?.(true)
    if (check) {
      this.queueAfter(check, sends, waiting => this.requeue(waiting))
    } else {
      this.requeue(sends)
    }
  }

  private requeue(sends: Send[]): void {
    const waiting = sends.filter(send => !send.isSettled)
    this.suspectQueue.addFirst(waiting.filter(send => this.suspects.has(send)))
    this.queue.addFirst(waiting.filter(send => !this.suspects.has(send)))
  }

  private settle(send: Send, error?: unknown): void {
    if (send.isSettled) {
      return
    }
    send.isSettled = true
    clearTimeout(send.timeout)
    clearTimeout(send.stopTimeout)
    this.unsettled.delete(send)
    this.queue.delete(send)
    this.suspectQueue.delete(send)
    this.suspects.delete(send)
    this.held.delete(send)
    if (this.unconfirmed.delete(send)) {
      this.abandoned.add(send)
    }
    if (error === undefined) {
      send.resolve()
    } else {
      send.reject(error)
    }
  }

  /**
   * Whether a queue may have a message, or get it later
   */
  private mayArrive(send: Send): boolean {
    return send.wasLost || this.unconfirmed.has(send)
  }

  private rejectStopped(send: Send): void {
    this.settle(
      send,
      this.notConfirmed(
        send.message,
        RabbitMqNotConfirmedReason.Stopped,
        this.mayArrive(send)
      )
    )
  }

  /**
   * Limits how long a send takes while the bus is stopping. The transport limits its copies itself.
   */
  private limitSend(send: Send): void {
    if (send.kind === 'copy') {
      return
    }
    clearTimeout(send.stopTimeout)
    send.stopTimeout = setTimeout(() => {
      if (send.kind === 'stored') {
        this.rejectStopped(send)
        this.pump()
      } else {
        this.warnWaiting()
      }
    }, this.stopLimit)
  }

  /**
   * Warns that the bus can't stop until messages are confirmed, now and every minute until they are
   */
  private warnWaiting(): void {
    if (this.waitingWarning) {
      return
    }
    const warn = () => {
      const waiting = [...this.unsettled].filter(
        ({ kind }) => kind === 'ordinary'
      )
      if (!waiting.length) {
        this.stopWarning()
        return
      }
      this.logger.warn(
        'The bus is stopping, but RabbitMQ has not confirmed messages that nothing else would send, so it waits for them. RabbitMQ may be unreachable, or low on memory or disk. To stop without them, kill the process. To limit the wait for a reconnect, set connectionRecovery.maxRetries. To keep the messages and stop without waiting, use withOutbox()',
        {
          count: waiting.length,
          messageNames: [
            ...new Set(waiting.map(({ message }) => message.messageName))
          ],
          isConnected: !!this.channel,
          isBlocked: this.isConnectionBlocked
        }
      )
    }
    this.waitingWarning = setInterval(warn, WAITING_WARNING_INTERVAL_MS)
    warn()
  }

  /**
   * Has `close()` check again whether it's done waiting
   */
  private signalChange(): void {
    if (this.isClosing) {
      this.changed.resolve()
      this.changed = Promise.withResolvers()
    }
  }

  private stopWarning(): void {
    clearInterval(this.waitingWarning)
    this.waitingWarning = undefined
  }

  /**
   * Whether `close()` should wait for the broker. While the connection is blocked, only for messages nothing else sends.
   */
  private isAnswerNeeded(): boolean {
    return this.isConnectionBlocked
      ? [...this.unconfirmed].some(({ kind }) => kind === 'ordinary')
      : this.unconfirmed.size + this.abandoned.size > 0
  }

  private notConfirmed(
    {
      messageName,
      isCopy,
      exchange,
      routingKey,
      options
    }: OutgoingRabbitMqMessage,
    reason: RabbitMqNotConfirmedReason,
    mayArrive: boolean,
    error?: unknown
  ): RabbitMqMessageNotConfirmed {
    return new RabbitMqMessageNotConfirmed(
      messageName,
      options.messageId,
      exchange || routingKey,
      reason,
      mayArrive,
      error,
      isCopy
    )
  }
}
