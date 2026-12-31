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
import { NatsPublisher } from './nats-publisher'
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
 * Settles received messages. A retry or dead letter is a copy, and the message is only acked once NATS has confirmed that,
 * so a crash in between repeats the message but never loses it.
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
   * Leaves a message with its receiver for another lease. NATS confirms this for a message that it has delivered again too,
   * so nobody can tell that it's lost. One that arrives late changes nothing.
   */
  async renew(raw: NatsTransportMessage): Promise<void> {
    if (!this.connection.isUsable) {
      throw new NatsTransportNotConnected()
    }
    try {
      await this.connection.request(
        raw.ackSubject,
        IN_PROGRESS,
        Math.min(this.leaseMs / 3, REQUEST_TIMEOUT_MS)
      )
    } catch (error) {
      throw this.connection.explain(error)
    }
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
    await this.publisher.write({
      messageName: RECEIVED_MESSAGE,
      subject: this.names.deadLetterSubject,
      body: raw.data,
      headers: copy.headers,
      id: raw.id,
      target: { stream: this.names.deadLetterStream }
    })
    await this.ack(raw)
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
    await this.publisher.write({
      messageName: RECEIVED_MESSAGE,
      subject: isScheduled ? this.names.retrySubject(raw.id) : queueSubject,
      body: raw.data,
      headers,
      // So that NATS drops the copy of a message that's delivered again because it wasn't acked
      id: raw.id,
      schedule: isScheduled
        ? { at: new Date(Date.now() + delay), target: queueSubject }
        : undefined,
      target: { stream }
    })
    await this.ack(raw)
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
