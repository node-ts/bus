import { MsgHdrs } from '@nats-io/transport-node'
import {
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  sleep
} from '@node-ts/bus-core'
import { NatsTransportNotConnected } from './error'
import {
  isNotFound,
  mayPass,
  NatsTransportConnection,
  REQUEST_TIMEOUT_MS,
  RETRY_INTERVAL_MS
} from './nats-connection'
import {
  DeliveryCounts,
  toDeadLetterHeaders,
  toRetryHeaders
} from './nats-message-format'
import { NatsNames } from './nats-names'
import { NatsPublisher, NatsWrite } from './nats-publisher'
import { NatsTransportMessage } from './nats-transport-message'

/**
 * Delays shorter than this aren't scheduled. NATS takes at least twice as long to send a scheduled message.
 */
const SHORTEST_SCHEDULE_MS: Milliseconds = 125

/**
 * The least time an ack is tried for. NATS delivers the message again after its lease, but an ack still ends that.
 */
const MIN_ACK_TIMEOUT_MS: Milliseconds = 30_000

const ACK = '+ACK'
const IN_PROGRESS = '+WPI'

/**
 * Names a message in errors, without what its sender chose
 */
const RECEIVED_MESSAGE = 'a received message'

/**
 * Whether NATS certainly hasn't delivered a message again
 */
export const isHeld = ({ heldUntil }: NatsTransportMessage): boolean =>
  performance.now() < heldUntil

/**
 * Settles received messages. A retry or dead letter is a copy, and the message is only acked once NATS has confirmed that,
 * so a crash in between repeats the message but never loses it.
 *
 * NATS takes a copy from whoever sends it, also from a receiver whose message it has delivered to another since. Each of
 * them could add one, and each of those could do the same. So a message is only copied while it's certainly held, which this
 * works out from when it arrived and was renewed. NATS can't be asked: it confirms anything about any delivery.
 */
export class NatsSettler {
  /**
   * How long a message is left with its receiver
   */
  leaseMs: Milliseconds

  /**
   * @param connection the transport's connection
   * @param publisher writes the copies
   * @param names the names of the queue's streams and subjects
   * @param leaseMs how long a message is left with its receiver, until the server says
   * @param getLogger the transport's logger, which it only has once it's prepared
   */
  constructor(
    private readonly connection: NatsTransportConnection,
    private readonly publisher: NatsPublisher,
    private readonly names: NatsNames,
    leaseMs: Milliseconds,
    private readonly getLogger: () => Logger
  ) {
    this.leaseMs = leaseMs
  }

  /**
   * Removes a message from the queue, and waits until NATS has confirmed it
   */
  async ack(raw: NatsTransportMessage): Promise<void> {
    const startedAt = performance.now()
    const timeoutMs = Math.max(this.leaseMs, MIN_ACK_TIMEOUT_MS)
    const left = () => timeoutMs - (performance.now() - startedAt)
    let lastError: unknown
    while (left() > 0 && (await this.connection.untilUsable(left()))) {
      try {
        await this.connection.request(
          raw.ackSubject,
          ACK,
          Math.max(1, Math.min(left(), REQUEST_TIMEOUT_MS))
        )
        return
      } catch (error) {
        if (this.connection.isClosed) {
          throw new NatsTransportNotConnected()
        }
        if (!mayPass(error)) {
          throw this.connection.explain(error)
        }
        if (await this.isConsumerGone(raw)) {
          this.getLogger().debug(
            'The consumer of a message was deleted, so there is nothing to ack',
            { id: raw.id }
          )
          return
        }
        lastError = error
      }
      await sleep(RETRY_INTERVAL_MS)
    }
    throw lastError ?? new NatsTransportNotConnected()
  }

  /**
   * Leaves a message with its receiver for another lease, unless NATS may have delivered it again by then
   * @returns whether it's certainly held. Once it isn't, it never is again: renewing it then would hold up whoever got it.
   */
  async renew(raw: NatsTransportMessage): Promise<boolean> {
    if (!isHeld(raw)) {
      return false
    }
    if (!this.connection.isUsable) {
      throw new NatsTransportNotConnected()
    }
    const askedAt = performance.now()
    try {
      await this.connection.request(
        raw.ackSubject,
        IN_PROGRESS,
        Math.min(this.leaseMs / 3, REQUEST_TIMEOUT_MS)
      )
    } catch (error) {
      throw this.connection.explain(error)
    }
    if (!isHeld(raw)) {
      // It may have reached the server too late
      return false
    }
    raw.heldUntil = Math.max(raw.heldUntil, askedAt + this.leaseMs)
    return true
  }

  /**
   * Puts a message back in the queue, with one more failed attempt
   * @throws MessageNotSendable if NATS wouldn't take the copy
   */
  async returnAfter(
    raw: NatsTransportMessage,
    delay: Milliseconds
  ): Promise<void> {
    await this.putBack(raw, delay, {
      failedAttempts: raw.failedAttempts + 1,
      abandonedDeliveries: 0
    })
  }

  /**
   * Puts a message back in the queue with the same counts
   * @throws MessageNotSendable if NATS wouldn't take the copy
   */
  async setAside(
    raw: NatsTransportMessage,
    delay: Milliseconds
  ): Promise<void> {
    const { failedAttempts, abandonedDeliveries } = raw
    await this.putBack(raw, delay, { failedAttempts, abandonedDeliveries })
  }

  /**
   * Moves a message to the dead letters
   * @throws MessageNotSendable if NATS wouldn't take the copy, however few headers it has
   */
  async deadLetter(
    raw: NatsTransportMessage,
    failure: MessageFailure
  ): Promise<void> {
    const copy = toDeadLetterHeaders(
      raw.headers,
      raw.data,
      failure,
      this.connection.maxPayload
    )
    if (!copy) {
      throw new MessageNotSendable(
        RECEIVED_MESSAGE,
        'NatsTransport',
        `its body of ${raw.data.length} bytes leaves no room for the headers of a dead letter`,
        'The message stays in its stream, and is delivered again. Raise max_payload in the configuration of the NATS server, or delete the message with `nats stream rmm`.'
      )
    }
    if (copy.dropped) {
      this.getLogger().warn(
        'Left out headers of a dead letter, since NATS would refuse them all',
        { id: raw.id, headers: copy.dropped }
      )
    }
    await this.replaceWith(raw, {
      subject: this.names.deadLetterSubject,
      headers: copy.headers,
      id: this.names.deadLetterId(raw.id),
      target: { stream: this.names.deadLetterStream }
    })
  }

  /**
   * Has NATS send a copy to the queue once it's due, and acks the message. NATS can hold back the message itself too, but
   * then doesn't tell a failed attempt from a process that stopped, and forgets the delay if this one does.
   */
  private async putBack(
    raw: NatsTransportMessage,
    delay: Milliseconds,
    counts: DeliveryCounts
  ): Promise<void> {
    const headers: MsgHdrs | undefined = toRetryHeaders(
      raw.headers,
      raw.data,
      counts,
      this.connection.maxPayload
    )
    if (!headers) {
      throw new MessageNotSendable(
        RECEIVED_MESSAGE,
        'NatsTransport',
        `a copy to retry it with has more headers than NATS takes, or is larger than its max_payload of ${this.connection.maxPayload} bytes`
      )
    }
    const { queueStream: stream, queueSubject } = this.names
    const isScheduled = delay >= SHORTEST_SCHEDULE_MS
    await this.replaceWith(raw, {
      subject: isScheduled ? this.names.retrySubject(raw.id) : queueSubject,
      headers,
      // Only this service writes to the stream, so another copy with this id is of the same message
      id: raw.id,
      schedule: isScheduled
        ? { at: new Date(Date.now() + delay), target: queueSubject }
        : undefined,
      target: { stream }
    })
  }

  /**
   * Writes a copy of a message, then acks it, if it's certainly held for as long as that takes. Otherwise NATS delivers it
   * again, or has.
   *
   * The id of the copy is the same each time for the same message, so that NATS drops one that's written again because the
   * message wasn't acked. It only remembers ids for a while, so that's not enough by itself.
   */
  private async replaceWith(
    raw: NatsTransportMessage,
    copy: Pick<NatsWrite, 'subject' | 'headers' | 'id' | 'schedule' | 'target'>
  ): Promise<void> {
    const renew = async () => {
      try {
        await this.renew(raw)
      } catch {
        // It's still held until its lease ends
      }
    }
    if (raw.heldUntil - performance.now() < this.leaseMs / 2) {
      await renew()
    }
    if (!isHeld(raw)) {
      this.getLogger().warn(
        "A message wasn't put back or dead-lettered, because its lease ended while it was being handled, so NATS delivers it again. If its handler takes long, have it stop on ctx.signal, or raise the limit of withMaxLeaseRenewal().",
        { id: raw.id, messageId: raw.attributes.messageId }
      )
      return
    }
    // It handles its own errors
    const renewing = setInterval(() => void renew(), this.leaseMs / 3)
    try {
      await this.publisher.write({
        ...copy,
        messageName: RECEIVED_MESSAGE,
        body: raw.data,
        until: () => raw.heldUntil
      })
      await this.ack(raw)
    } finally {
      clearInterval(renewing)
    }
  }

  private async isConsumerGone({
    stream,
    consumer
  }: NatsTransportMessage): Promise<boolean> {
    try {
      await this.connection.manager.consumers.info(stream, consumer)
      return false
    } catch (error) {
      return isNotFound(error)
    }
  }
}
