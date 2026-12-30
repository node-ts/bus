import {
  ConnectionHealth,
  EndpointNotFound,
  Logger,
  Milliseconds,
  serializeError
} from '@node-ts/bus-core'
import { ConfirmChannel, IllegalOperationError } from 'amqplib'
import { isChannelLost } from './broker-error'
import {
  RabbitMqMessageNotConfirmed,
  RabbitMqNotConfirmedReason,
  RabbitMqTopologyRefused
} from './error'
import { OutgoingRabbitMqMessage } from './rabbitmq-message-format'
import { RabbitMqServiceQueue } from './rabbitmq-service-queue'
import { settleBy } from './settle-by'

/**
 * The most messages that are sent but not confirmed yet. It bounds what a lost connection can repeat, and what amqplib
 * buffers.
 */
export const MAX_UNCONFIRMED = 256

/**
 * How many suspects are sent together at first. With 16, it takes at most 32 round trips to find a bad one among
 * `MAX_UNCONFIRMED`.
 */
const SUSPECT_GROUP_SIZE = 16
/**
 * How many times the broker can close the connection with an error for a message that's sent alone before it's refused.
 * Once isn't enough, since something else on the connection can cause it.
 */
const MAX_CONNECTION_ERRORS = 2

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
 * - `copy`: of a received message, which is only acked once its copy is confirmed
 * - `stored`: a message the bus has stored, and sends again if this send fails, so it has a time limit
 * - `ordinary`: any other, which nothing else will send, so it waits for as long as it takes
 */
type SendKind = 'copy' | 'stored' | 'ordinary'

interface Send {
  readonly kind: SendKind
  readonly message: OutgoingRabbitMqMessage
  readonly isNeeded: (() => boolean) | undefined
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
   * How many times the broker closed the connection with an error while it was sent alone, since it last accepted it
   */
  connectionErrors: number
  /**
   * Whether its exchange was checked again after the broker said it doesn't exist
   */
  wasRechecked: boolean
  /**
   * Whether it waits for its exchange to be checked or declared
   */
  isChecking: boolean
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

  all(): Send[] {
    const { copy, stored, ordinary } = this.sends
    return [...copy, ...stored, ...ordinary]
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
}

/**
 * Identifies a mandatory message, since the broker returns one with its routing key and `messageId` but no delivery tag
 */
const toReturnKey = (routingKey: string, messageId: unknown): string =>
  `${routingKey}\0${typeof messageId === 'string' ? messageId : ''}`

const returnKeyOf = ({ message }: Send): string =>
  toReturnKey(message.routingKey, message.options.messageId)

/**
 * Splits suspects into smaller groups, to find the one the broker refuses
 */
const splitSuspects = (sends: Send[]): Send[][] => {
  const size = sends.length > SUSPECT_GROUP_SIZE ? SUSPECT_GROUP_SIZE : 1
  return Array.from({ length: Math.ceil(sends.length / size) }, (_, i) =>
    sends.slice(i * size, (i + 1) * size)
  )
}

/**
 * Sends messages on a confirm channel of its own, and settles each send once the broker confirms it has the message.
 *
 * If the channel or connection is lost first, what wasn't confirmed is sent again with the same `messageId`. If the
 * broker closed it with an error, any of those messages may be why. So they're sent again in groups before anything
 * else, each with a request after it that the broker only answers if it accepted the group. A group it closes for again
 * is split into single messages, and one it closes for alone is rejected.
 *
 * A send never resolves unless the broker confirmed it.
 */
export class RabbitMqPublisher {
  private channel: ConfirmChannel | undefined
  private isOpening = false
  private isClosing = false
  /**
   * Since when the broker hasn't read from the connection, if it has stopped
   */
  private blockedSince: Date | undefined
  private isConnected = true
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
   * What may be why the broker closed the channel or connection with an error, in the groups it's sent again in. Nothing
   * else is sent until the broker has accepted them.
   */
  private suspects: Send[][] = []
  /**
   * The suspects that are written, until the broker accepts them
   */
  private probed: Send[] | undefined
  /**
   * What was written on this channel and isn't confirmed yet
   */
  private readonly unconfirmed = new Set<Send>()
  /**
   * The unconfirmed mandatory messages, which the broker returns if their queue doesn't exist
   */
  private readonly returnable = new Map<string, Send>()
  /**
   * Sends that wait for the broker to accept the topology. They're only held while there's a channel, and don't hold up
   * the others.
   */
  private readonly held = new Set<Send>()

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
   * @param serviceQueue knows why a message can't be sent yet, if it can't. That's asked just before a message is written,
   * and again after `recheckHeld()`.
   * @param maxUnconfirmed how many messages can be unconfirmed at once
   */
  constructor(
    private readonly openChannel: () => Promise<ConfirmChannel>,
    private readonly logger: Logger,
    private readonly serviceQueue: RabbitMqServiceQueue,
    private readonly maxUnconfirmed = MAX_UNCONFIRMED
  ) {}

  /**
   * Whether the broker has stopped reading from the connection, because it's low on memory or disk
   */
  get isBlocked(): boolean {
    return !!this.blockedSince
  }

  /**
   * What's wrong while the broker has stopped reading, or `undefined` if it hasn't
   */
  get problem(): ConnectionHealth | undefined {
    return this.isBlocked
      ? {
          status: 'down',
          since: this.blockedSince,
          reason:
            'RabbitMQ stopped reading from the connection, as it does when it is low on memory or disk'
        }
      : undefined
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
   * @param isNeeded whether the copy has to be made. Once it doesn't, it resolves without being sent, since the broker
   * delivers the original again.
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
   * Checks again whether the sends that wait for the topology can be sent, or are still needed
   */
  recheckHeld(): void {
    this.releaseHeld()
    this.pump()
  }

  /**
   * Holds back stored messages and copies while the broker isn't reading from the connection. It would still deliver
   * them once it does, as well as what the bus sends in their place.
   */
  setBlocked(isBlocked: boolean): void {
    this.blockedSince = isBlocked
      ? (this.blockedSince ?? new Date())
      : undefined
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
    this.isConnected = false
    if (this.isClosing) {
      this.rejectUnwritable()
    }
    this.setBlocked(false)
  }

  /**
   * The connection is back
   */
  connectionRestored(): void {
    this.isConnected = true
  }

  /**
   * Writes what can still be written, rejects the rest, waits for the broker to confirm what it was sent, and closes
   * the channel. A message that nothing else would send, and that waits for the check of its exchange or for the
   * channel, is written once that's done.
   *
   * While the broker isn't reading from the connection, it waits for as long as that takes, with a warning, if there are
   * messages nothing else would send. Closing the connection would lose what the broker hasn't read yet.
   * @param timeoutMs how long to wait for the broker while it's reading
   * @param signal aborted once the bus doesn't wait for this any more
   * @returns when that time is up, as a timestamp in milliseconds
   */
  async close(timeoutMs: Milliseconds, signal?: AbortSignal): Promise<number> {
    this.isClosing = true
    this.rejectUnwritable()
    this.pump()

    let deadline = Date.now() + timeoutMs
    while (this.isAnswerNeeded() && (this.isBlocked || Date.now() < deadline)) {
      if (this.isBlocked) {
        this.warnWaiting()
        await this.changed.promise
        deadline = Date.now() + timeoutMs
      } else {
        await settleBy(this.changed.promise, deadline, signal)
      }
    }

    for (const send of [...this.unsettled]) {
      this.rejectStopped(send)
    }
    this.stopWarning()
    if (this.channel && !this.isBlocked) {
      // It fails if the channel is already closing
      await settleBy(
        this.channel.close().catch(() => undefined),
        deadline,
        signal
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
      const send: Send = {
        kind,
        message,
        isNeeded,
        resolve,
        reject,
        isSettled: false,
        wasLost: false,
        wasLostWithConnection: false,
        connectionErrors: 0,
        wasRechecked: false,
        isChecking: false,
        isReturned: false
      }
      this.unsettled.add(send)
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
          waiting.forEach(s => this.queue.add(s))
        )
      } else {
        this.queue.add(send)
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
    sends.forEach(send => (send.isChecking = true))
    check
      .finally(() => sends.forEach(send => (send.isChecking = false)))
      .then(
        () => queue(sends.filter(send => !send.isSettled)),
        (error: unknown) =>
          sends.forEach(send =>
            // It isn't checked again once the transport is closing
            this.isClosing && isChannelLost(error)
              ? this.rejectStopped(send)
              : this.settle(send, error)
          )
      )
      .then(() => {
        this.pump()
        this.signalChange()
      })
      .catch((error: unknown) =>
        this.logger.error('Could not send messages to RabbitMQ', {
          error: serializeError(error)
        })
      )
  }

  /**
   * Writes every send that can be written, or opens a channel to write them on
   */
  private pump(): void {
    if (this.isClosing) {
      this.writeLast()
      return
    }
    if (!this.channel) {
      if (this.queue.size || this.suspects.length) {
        void this.open()
      }
      return
    }
    while (this.probed || this.suspects.length) {
      if (this.probed || this.isBlocked || !this.probe()) {
        return
      }
    }
    let send = this.next()
    while (send && this.write(send)) {
      send = this.next()
    }
  }

  /**
   * Writes what's queued while closing, however much is unconfirmed. Nothing else will send it, and the broker may be
   * about to take it.
   */
  private writeLast(): void {
    for (const send of [...this.queue.ofKind('ordinary')]) {
      if (!this.channel) {
        void this.open()
        return
      }
      if (!this.write(send)) {
        return
      }
    }
  }

  /**
   * Writes the next group of suspects, and a request after it. The broker handles a channel's requests in order, so an
   * answer means it accepted them, even if their queues never confirm them.
   * @returns false if the channel is closing
   */
  private probe(): boolean {
    const channel = this.channel!
    const group = this.suspects.shift()!
    if (!group.every(send => this.write(send))) {
      this.suspects.unshift(group)
      return false
    }
    // Others were settled, or wait for the topology
    const probed = group.filter(send => this.unconfirmed.has(send))
    if (!probed.length) {
      return true
    }
    this.probed = probed
    channel.prefetch(0).then(
      () => {
        if (channel === this.channel) {
          probed.forEach(send => (send.connectionErrors = 0))
          this.probed = undefined
          this.pump()
        }
      },
      // The channel closed, which closed() deals with
      () => undefined
    )
    return true
  }

  /**
   * The send to write next, or undefined if none can be written yet
   */
  private next(): Send | undefined {
    const copy = this.firstWritable('copy')
    if (copy || this.unconfirmed.size >= this.maxUnconfirmed) {
      return copy
    }
    return this.firstWritable('stored') ?? this.firstWritable('ordinary')
  }

  private firstWritable(kind: SendKind): Send | undefined {
    if (this.isBlocked && kind !== 'ordinary') {
      return undefined
    }
    for (const send of this.queue.ofKind(kind)) {
      if (!this.isReturnKeyTaken(send)) {
        return send
      }
    }
    return undefined
  }

  /**
   * Whether a return could be for another message, since one with the same key is unconfirmed
   */
  private isReturnKeyTaken(send: Send): boolean {
    return (
      !!send.message.options.mandatory && this.returnable.has(returnKeyOf(send))
    )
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
    const refusal = this.serviceQueue.refusalFor(message)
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
    this.unconfirmed.add(send)
    send.isReturned = false
    if (message.options.mandatory && !this.isReturnKeyTaken(send)) {
      this.returnable.set(returnKeyOf(send), send)
    }
    return true
  }

  private hold(send: Send): void {
    if (this.isClosing) {
      this.rejectStopped(send)
      return
    }
    this.queue.delete(send)
    this.held.add(send)
  }

  /**
   * Queues the sends that were held, ahead of those made since
   */
  private releaseHeld(): void {
    const sends = [...this.held]
    this.held.clear()
    this.queue.addFirst(sends)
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
      this.settle(send, new EndpointNotFound('RabbitMqTransport'))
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
      if (this.isClosing && !this.queue.size) {
        // The connection is closing too
        channel.close().catch(() => undefined)
        return
      }
      this.use(channel)
    } catch (error) {
      for (const send of [...this.suspects.flat(), ...this.queue.all()]) {
        if (this.isClosing) {
          this.rejectStopped(send)
        } else {
          this.settle(send, error)
        }
      }
    } finally {
      this.isOpening = false
    }
    this.pump()
    this.signalChange()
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
    const { probed } = this
    const error = channelError ?? this.connectionError
    this.channel = undefined
    this.probed = undefined
    this.unconfirmed.clear()
    this.returnable.clear()
    for (const send of lost) {
      send.wasLost = true
      send.wasLostWithConnection ||= !channelError
    }
    if (this.isClosing) {
      lost.forEach(send => this.rejectStopped(send))
      this.signalChange()
      // The connection's own events follow this one
      setImmediate(() => this.pump())
      return
    }

    const contentLimit = CONTENT_TOO_LARGE.exec(channelError?.message ?? '')
    if (channelError && contentLimit) {
      this.contentLimit = {
        bytes: Number(contentLimit[1]),
        error: channelError
      }
    }

    // If a group was being tried, the broker had accepted everything else
    const doubted = probed ?? lost
    const recheck =
      channelError?.code === NOT_FOUND
        ? doubted.filter(
            ({ message, wasRechecked }) =>
              message.ensureExchange && !wasRechecked
          )
        : []
    const suspects = doubted.filter(send => !recheck.includes(send))
    if (error && probed?.length === 1 && suspects.length) {
      this.blame(probed[0], error, !!channelError)
    }
    if (error || probed) {
      const unsettled = suspects.filter(({ isSettled }) => !isSettled)
      const groups = error ? splitSuspects(unsettled) : [unsettled]
      this.suspects.unshift(...groups.filter(group => group.length))
    }

    // Before those that were written, so that they're queued after them
    this.releaseHeld()
    const elsewhere = new Set([...recheck, ...this.suspects.flat()])
    this.queue.addFirst(
      lost.filter(send => !send.isSettled && !elsewhere.has(send))
    )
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
   * Refuses a message that the broker closed the channel or connection for while it was sent alone, unless something else
   * on the connection could have been why
   */
  private blame(send: Send, error: Error, isChannelError: boolean): void {
    if (!isChannelError && ++send.connectionErrors < MAX_CONNECTION_ERRORS) {
      return
    }
    this.settle(
      send,
      this.notConfirmed(
        send.message,
        RabbitMqNotConfirmedReason.Refused,
        send.wasLostWithConnection,
        error
      )
    )
  }

  /**
   * Checks or declares the exchange of messages again, after the broker said it doesn't exist, before sending them again
   */
  private checkAgain(sends: Send[]): void {
    sends.forEach(send => (send.wasRechecked = true))
    const check = sends[0].message.ensureExchange?.(true)
    if (check) {
      this.queueAfter(check, sends, waiting => this.queue.addFirst(waiting))
    } else {
      this.queue.addFirst(sends)
    }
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
    this.suspects = this.suspects
      .map(group => group.filter(other => other !== send))
      .filter(group => group.length)
    this.held.delete(send)
    this.unconfirmed.delete(send)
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
   * Rejects what can't be written any more while closing. A message that nothing else would send can be, once its
   * exchange is checked or there's a channel, unless the connection is lost.
   */
  private rejectUnwritable(): void {
    const queued = new Set(this.queue.ofKind('ordinary'))
    for (const send of [...this.unsettled]) {
      const isWritable =
        this.isConnected &&
        send.kind === 'ordinary' &&
        (send.isChecking || queued.has(send))
      if (!this.unconfirmed.has(send) && !isWritable) {
        this.rejectStopped(send)
      }
    }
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
          isBlocked: this.isBlocked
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
   * Whether `close()` should wait for the broker. While the connection is blocked, only for what's written and nothing
   * else sends.
   */
  private isAnswerNeeded(): boolean {
    return this.isBlocked
      ? [...this.unconfirmed].some(({ kind }) => kind === 'ordinary')
      : this.unsettled.size > 0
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
      // The sender of a request chose the address of its reply, and errors are logged
      exchange || (isCopy ? routingKey : 'its return address'),
      reason,
      mayArrive,
      error,
      isCopy
    )
  }
}
