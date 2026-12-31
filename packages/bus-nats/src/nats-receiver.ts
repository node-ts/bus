import { JsMsg } from '@nats-io/jetstream'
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
import { NatsTransportConnection } from './nats-connection'
import {
  ABANDONED_DELIVERIES_HEADER,
  FAILED_ATTEMPTS_HEADER,
  readAttributes,
  readCount,
  readHeaders
} from './nats-message-format'
import { NatsSettler } from './nats-settler'
import { NatsSubscription } from './nats-subscription'
import { NatsTransportMessage } from './nats-transport-message'
import { settleWithin } from './settle-within'

/**
 * The longest `stop()` waits to give back the messages that weren't read
 */
const STOP_TIMEOUT_MS: Milliseconds = 3_000

/**
 * The name and stream of a consumer to receive from
 */
export interface NatsConsumerName {
  stream: string
  consumer: string
}

/**
 * The subject to settle a message on. The client has methods for that, but an ack that got no answer can't be tried again with
 * them. Its public type leaves out the subject.
 */
const replyOf = (message: JsMsg): string =>
  (message as JsMsg & { reply: string }).reply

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
    this.subscriptions = consumers.map(
      ({ stream, consumer }) =>
        new NatsSubscription(
          stream,
          consumer,
          this.connection,
          {
            onMessage: message => this.receive(message),
            onEnded: () => this.ask(),
            onError: error => this.rejectWaiters(error)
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
  }

  /**
   * Gets a message that's held, or else waits for one
   */
  async read(): Promise<TransportMessage<NatsTransportMessage> | undefined> {
    if (!this.isStarted) {
      return undefined
    }
    const [held] = this.held
    if (held) {
      this.letGo(held)
      return held.message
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
    const problem = problems.find(({ isMissing }) => isMissing) ?? problems[0]
    return problem
      ? {
          status: 'down',
          since: problem.since,
          answeredAt,
          reason: problem.isMissing
            ? 'A NATS consumer that the bus receives through does not exist'
            : 'NATS has not answered for a consumer that the bus receives through'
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

  private receive(jsMessage: JsMsg): void {
    const message = this.toTransportMessage(jsMessage)
    if (!message) {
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
   * Converts a message for the bus, or dead-letters it if it can't be parsed
   */
  private toTransportMessage(
    jsMessage: JsMsg
  ): TransportMessage<NatsTransportMessage> | undefined {
    const { stream, consumer, streamSequence, deliveryCount } = jsMessage.info
    const headers = readHeaders(jsMessage.headers)
    const attributes = readAttributes(headers)
    const raw: NatsTransportMessage = {
      id: `${stream}:${streamSequence}:${jsMessage.timestampNanos}`,
      stream,
      consumer,
      subject: jsMessage.subject,
      data: jsMessage.data,
      headers,
      attributes,
      failedAttempts: readCount(headers, FAILED_ATTEMPTS_HEADER),
      abandonedDeliveries:
        readCount(headers, ABANDONED_DELIVERIES_HEADER) + deliveryCount - 1,
      ackSubject: replyOf(jsMessage)
    }
    try {
      return {
        id: raw.id,
        domainMessage: this.deserialize(jsMessage.string()),
        raw,
        attributes,
        failedAttempts: raw.failedAttempts,
        abandonedDeliveries: raw.abandonedDeliveries
      }
    } catch (error) {
      // Parsing fails the same way every time, so retrying can't help
      const moving = this.deadLetterUnreadable(raw, error).finally(() =>
        this.unreadable.delete(moving)
      )
      this.unreadable.add(moving)
      // Its place goes to another message
      this.ask()
      return undefined
    }
  }

  private async deadLetterUnreadable(
    raw: NatsTransportMessage,
    error: unknown
  ): Promise<void> {
    const logger = this.getLogger()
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
    try {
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
