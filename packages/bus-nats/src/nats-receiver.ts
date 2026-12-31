import { Msg } from '@nats-io/transport-node'
import {
  ConnectionHealth,
  createMessageFailure,
  Logger,
  Milliseconds,
  ResourcesNotProvisioned,
  serializeError,
  TransportInitializationOptions,
  TransportMessage
} from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { NatsTransportNotConnected } from './error'
import { LoopClock } from './loop-clock'
import { NatsTransportConnection } from './nats-connection'
import { readDelivery } from './nats-delivery'
import {
  ABANDONED_DELIVERIES_HEADER,
  FAILED_ATTEMPTS_HEADER,
  readAttributes,
  readCount,
  readHeaders
} from './nats-message-format'
import { isHeld, NatsSettler } from './nats-settler'
import { NatsConsumerProblem, NatsSubscription } from './nats-subscription'
import { NatsTransportMessage } from './nats-transport-message'
import { settleWithin } from './settle-within'

/**
 * The longest `stop()` waits to give back the messages that weren't read
 */
const STOP_TIMEOUT_MS: Milliseconds = 3_000

/**
 * The most time between two looks at how busy the process is
 */
const MAX_CLOCK_INTERVAL_MS: Milliseconds = 1_000

/**
 * The name and stream of a consumer to receive from
 */
export interface NatsConsumerName {
  stream: string
  consumer: string
}

/**
 * What `bus.health()` says of a consumer that can't be received from
 */
const PROBLEM_REASONS: Record<NatsConsumerProblem, string> = {
  missing: 'A NATS consumer that the bus receives through does not exist',
  paused: 'A NATS consumer that the bus receives through is paused',
  unanswered:
    'NATS has not answered for a consumer that the bus receives through'
}

/**
 * A read waiting for a message
 */
interface Waiter {
  resolve: (message: TransportMessage<NatsTransportMessage> | undefined) => void
  reject: (error: unknown) => void
}

/**
 * A message that arrived when no read was waiting any more, and is held for the next one
 */
interface HeldMessage {
  message: TransportMessage<NatsTransportMessage>
  receivedAt: number
  timer?: NodeJS.Timeout
}

/**
 * Receives from all the consumers of the queue, and gives each message to a read.
 *
 * Every consumer is asked for as many messages as there are reads, since only one of them may have any. So when several do,
 * more arrive than are read. Those are held for the next reads, and put back in the queue after one lease, as another
 * instance may have nothing to do.
 */
export class NatsReceiver {
  private subscriptions: NatsSubscription[] = []
  private waiters: Waiter[] = []
  private readonly held = new Set<HeldMessage>()
  /**
   * Messages that couldn't be parsed, on their way to the dead letters
   */
  private readonly unreadable = new Set<Promise<void>>()
  private readonly clock = new LoopClock()
  private isStarted = false
  private isAsking = false

  /**
   * @param connection the transport's connection
   * @param settler what gives back and dead-letters messages
   * @param deserialize reads the body of a message
   * @param endpointName the name of the queue
   * @param getLogger the transport's logger, which it only has once it's prepared
   */
  constructor(
    private readonly connection: NatsTransportConnection,
    private readonly settler: NatsSettler,
    private readonly deserialize: (body: string) => Message,
    private readonly endpointName: string,
    private readonly getLogger: () => Logger
  ) {
    connection.watch({
      connectionLost: () => {
        this.closeRequests()
        if (connection.isClosed) {
          this.rejectWaiters(new NatsTransportNotConnected())
        }
      },
      connectionRegained: () => {
        this.closeRequests()
        this.ask()
      }
    })
  }

  /**
   * Tells the bus of messages that couldn't be parsed
   */
  reportUnreadableMessage: TransportInitializationOptions['reportUnreadableMessage']

  /**
   * Starts receiving. It doesn't wait for the server, which `health()` reports.
   */
  start(consumers: NatsConsumerName[]): void {
    if (this.isStarted) {
      return
    }
    this.isStarted = true
    this.clock.start(Math.min(this.settler.leaseMs / 20, MAX_CLOCK_INTERVAL_MS))
    const leases = new Map<string, Milliseconds>()
    this.subscriptions = consumers.map(
      ({ stream, consumer }) =>
        new NatsSubscription(
          stream,
          consumer,
          this.connection,
          {
            onMessage: message => this.receive(message),
            onEnded: () => this.ask(),
            onError: error => this.rejectWaiters(error),
            onLease: leaseMs => {
              leases.set(stream, leaseMs)
              this.settler.leaseMs = Math.min(...leases.values())
            }
          },
          this.getLogger()
        )
    )
    // It handles its own errors
    this.subscriptions.forEach(subscription => void subscription.check())
  }

  /**
   * Stops receiving, ends the reads that are waiting, and puts back what they didn't get
   */
  async stop(): Promise<void> {
    if (!this.isStarted) {
      return
    }
    this.isStarted = false
    const { subscriptions, waiters } = this
    this.subscriptions = []
    this.waiters = []
    waiters.forEach(({ resolve }) => resolve(undefined))
    const stopping = Promise.all(
      subscriptions.map(async subscription => subscription.stop())
    ).then(async () => {
      const held = [...this.held]
      await Promise.all([
        ...this.unreadable,
        ...held.map(async message => this.giveBack(message))
      ])
    })
    await settleWithin(stopping, STOP_TIMEOUT_MS)
    this.clock.stop()
  }

  /**
   * Gets a message that's held, or else waits for one
   */
  async read(): Promise<TransportMessage<NatsTransportMessage> | undefined> {
    if (!this.isStarted) {
      return undefined
    }
    for (const held of this.held) {
      this.letGo(held)
      // Otherwise NATS delivers it again
      if (isHeld(held.message.raw)) {
        return held.message
      }
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
      this.ask()
    })
  }

  /**
   * What `bus.health()` shows of receiving, when the connection can be used
   */
  health(): ConnectionHealth {
    const { subscriptions } = this
    const answers = subscriptions.flatMap(({ answeredAt }) => answeredAt ?? [])
    const answeredAt = answers.length
      ? new Date(Math.max(...answers.map(Number)))
      : undefined
    const problems = subscriptions
      .flatMap(({ problem }) => problem ?? [])
      .sort((a, b) => Number(a.since) - Number(b.since))
    const problem = problems.find(({ why }) => why === 'missing') ?? problems[0]
    return problem
      ? {
          status: 'down',
          since: problem.since,
          answeredAt,
          reason: PROBLEM_REASONS[problem.why]
        }
      : { status: 'up', answeredAt }
  }

  private closeRequests(): void {
    this.subscriptions.forEach(subscription => subscription.close())
  }

  /**
   * Asks for messages for the reads that are waiting, once for all those that begin together
   */
  private ask(): void {
    if (this.isAsking) {
      return
    }
    this.isAsking = true
    setImmediate(() => {
      this.isAsking = false
      this.subscriptions.forEach(subscription =>
        subscription.ask(this.waiters.length)
      )
    })
  }

  private rejectWaiters(error: unknown): void {
    const { waiters } = this
    this.waiters = []
    waiters.forEach(({ reject }) => reject(error))
  }

  /**
   * Takes a message that has arrived. Whatever is wrong with it, it's settled by itself: anyone who may publish to the
   * stream can put anything there, and others wait behind it.
   */
  private receive(received: Msg): void {
    const raw = this.toRaw(received)
    if (!raw) {
      return
    }
    let message: TransportMessage<NatsTransportMessage>
    try {
      message = this.parse(raw, received)
    } catch (error) {
      // Parsing fails the same way every time, so retrying can't help. It handles its own errors.
      const moving = this.deadLetterUnreadable(raw, error).finally(() =>
        this.unreadable.delete(moving)
      )
      this.unreadable.add(moving)
      // Its place goes to another message
      this.ask()
      return
    }
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter.resolve(message)
    } else {
      this.hold(message)
    }
  }

  /**
   * Reads what's needed to settle a message, which never fails for one that a consumer delivered
   */
  private toRaw(received: Msg): NatsTransportMessage | undefined {
    const delivery = readDelivery(received.reply)
    if (!delivery) {
      this.getLogger().warn(
        'Ignored a message that was sent straight to the connection of the transport, and not by a NATS consumer'
      )
      return undefined
    }
    const { stream, consumer, sequence, storedAt } = delivery
    return {
      id: `${stream}:${sequence}:${storedAt}`,
      stream,
      consumer,
      subject: received.subject,
      data: received.data,
      headers: new Map(),
      attributes: { attributes: {}, stickyAttributes: {} },
      failedAttempts: 0,
      abandonedDeliveries: delivery.deliveryCount - 1,
      ackSubject: received.reply!,
      heldUntil: this.clock.earliestArrival + this.settler.leaseMs
    }
  }

  /**
   * Reads the headers and body of a message for the bus
   * @throws any error if it can't
   */
  private parse(
    raw: NatsTransportMessage,
    received: Msg
  ): TransportMessage<NatsTransportMessage> {
    // The client only parses them now, and throws if a name has a space, for example, which the server doesn't mind
    raw.headers = readHeaders(received.headers)
    raw.attributes = readAttributes(raw.headers)
    raw.failedAttempts = readCount(raw.headers, FAILED_ATTEMPTS_HEADER)
    raw.abandonedDeliveries += readCount(
      raw.headers,
      ABANDONED_DELIVERIES_HEADER
    )
    return {
      id: raw.id,
      domainMessage: this.deserialize(received.string()),
      raw,
      attributes: raw.attributes,
      failedAttempts: raw.failedAttempts,
      abandonedDeliveries: raw.abandonedDeliveries
    }
  }

  private async deadLetterUnreadable(
    raw: NatsTransportMessage,
    error: unknown
  ): Promise<void> {
    const logger = this.getLogger()
    try {
      logger.warn(
        "A message can't be parsed, so it's moved to the dead letters",
        { id: raw.id, error: serializeError(error) }
      )
      const failure = createMessageFailure(error, {
        failedAttempts: raw.failedAttempts + 1,
        endpoint: this.endpointName,
        messageId: raw.attributes.messageId
      })
      const deadLettered = this.settler.deadLetter(raw, failure)
      this.reportUnreadableMessage?.(failure, deadLettered)
      await deadLettered
    } catch (deadLetterError) {
      logger.error(
        "A message that can't be parsed couldn't be moved to the dead letters. NATS delivers it again.",
        { id: raw.id, error: serializeError(deadLetterError) }
      )
    }
  }

  /**
   * Holds a message for the next read, and renews it meanwhile
   */
  private hold(message: TransportMessage<NatsTransportMessage>): void {
    const held: HeldMessage = { message, receivedAt: performance.now() }
    this.held.add(held)
    if (!this.isStarted) {
      // stop() puts it back
      return
    }
    const leaseMs = this.settler.leaseMs
    held.timer = setInterval(() => {
      if (!isHeld(message.raw)) {
        // NATS delivers it again
        this.letGo(held)
        return
      }
      if (performance.now() - held.receivedAt >= leaseMs) {
        // It handles its own errors
        void this.giveBack(held)
        return
      }
      this.settler
        .renew(message.raw)
        .catch(error =>
          this.getLogger().debug(
            "A message that is held couldn't be renewed. It's tried again.",
            { id: message.id, error: serializeError(error) }
          )
        )
    }, leaseMs / 3)
  }

  private letGo(held: HeldMessage): void {
    clearInterval(held.timer)
    this.held.delete(held)
  }

  /**
   * Puts a message that wasn't read back in the queue, or dead-letters it if its queue is gone. A failure is only logged:
   * NATS delivers it again after its lease.
   */
  private async giveBack(held: HeldMessage): Promise<void> {
    this.letGo(held)
    const { raw } = held.message
    try {
      try {
        await this.settler.setAside(raw, 0)
      } catch (error) {
        if (!(error instanceof ResourcesNotProvisioned)) {
          throw error
        }
        await this.settler.deadLetter(
          raw,
          createMessageFailure(error, {
            failedAttempts: raw.failedAttempts,
            endpoint: this.endpointName,
            messageId: raw.attributes.messageId
          })
        )
      }
    } catch (error) {
      this.getLogger().warn(
        "A message that was received but not handled couldn't be put back. NATS delivers it again after ackWaitMs.",
        { id: raw.id, error: serializeError(error) }
      )
    }
  }
}
