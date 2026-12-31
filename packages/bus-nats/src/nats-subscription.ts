import {
  Consumer,
  ConsumerInfo,
  ConsumerMessages,
  JetStreamError,
  JsMsg
} from '@nats-io/jetstream'
import {
  Logger,
  Milliseconds,
  ResourcesNotProvisioned,
  serializeError,
  sleep
} from '@node-ts/bus-core'
import { NatsTransportNotConnected } from './error'
import {
  isNotFound,
  mayPass,
  NatsTransportConnection,
  RETRY_INTERVAL_MS
} from './nats-connection'

/**
 * How long one request for messages waits on the server for them
 */
const FETCH_EXPIRES_MS: Milliseconds = 30_000

/**
 * How many requests in a row may fail before the reads are told, which is after about two seconds
 */
const FAILURES_BEFORE_ERROR = 8

const NANOS_PER_MS = 1_000_000

/**
 * How long a consumer leaves a message with its receiver
 */
export const ackWaitOf = ({ config }: ConsumerInfo): Milliseconds =>
  Math.floor(config.ack_wait! / NANOS_PER_MS)

/**
 * Names a consumer in errors
 */
export const describeConsumer = (stream: string, consumer: string): string =>
  `NATS consumer ${consumer} on stream ${stream}`

/**
 * Who a subscription tells what it receives
 */
export interface NatsSubscriptionReceiver {
  /**
   * Called with each message as it arrives
   */
  onMessage(message: JsMsg): void
  /**
   * Called when a request for messages has ended, so there may be reads to ask again for
   */
  onEnded(): void
  /**
   * Called when it can't receive
   */
  onError(error: unknown): void
}

/**
 * Receives from one consumer of the queue. It asks for a number of messages at a time, since a client that asks for more
 * than are being waited for would hold messages that another instance could handle.
 */
export class NatsSubscription {
  /**
   * When it stopped receiving, and whether that's because its consumer is missing. It's set until the server has answered.
   */
  problem: { since: Date; isMissing: boolean } | undefined = {
    since: new Date(),
    isMissing: false
  }
  /**
   * When the server last answered for the consumer
   */
  answeredAt: Date | undefined
  private consumer: Consumer | undefined
  private checking: Promise<Consumer> | undefined
  private isStopped = false
  /**
   * How many messages were asked for and haven't arrived
   */
  private asked = 0
  /**
   * How many requests failed since the last one that didn't
   */
  private failures = 0
  private readonly fetches = new Set<ConsumerMessages>()
  private readonly running = new Set<Promise<void>>()

  /**
   * @param stream the name of the stream
   * @param name the name of the consumer
   * @param connection the transport's connection
   * @param receiver who it tells what it receives
   * @param logger the transport's logger
   */
  constructor(
    readonly stream: string,
    readonly name: string,
    private readonly connection: NatsTransportConnection,
    private readonly receiver: NatsSubscriptionReceiver,
    private readonly logger: Logger
  ) {}

  /**
   * Asks for as many messages as are wanted, less those it has already asked for
   */
  ask(wanted: number): void {
    const count = wanted - this.asked
    if (count <= 0 || this.isStopped || !this.connection.isUsable) {
      return
    }
    this.asked += count
    const fetching = this.fetch(count).finally(() => {
      this.running.delete(fetching)
      this.receiver.onEnded()
    })
    this.running.add(fetching)
  }

  /**
   * Checks that the consumer exists, so that health shows it before anything is read
   */
  async check(): Promise<void> {
    try {
      await this.getConsumer()
    } catch {
      // The next read reports it
    }
  }

  /**
   * Ends what it has asked for. The client can't tell when the server lost a request, such as with its connection.
   */
  close(): void {
    this.fetches.forEach(messages => void messages.close())
  }

  /**
   * Stops receiving, and waits for what has arrived
   */
  async stop(): Promise<void> {
    this.isStopped = true
    this.close()
    await Promise.all(this.running)
  }

  private async fetch(count: number): Promise<void> {
    let left = count
    try {
      const consumer = await this.getConsumer()
      if (this.isStopped || !this.connection.isUsable) {
        return
      }
      const messages = await consumer.fetch({
        max_messages: count,
        expires: FETCH_EXPIRES_MS
      })
      this.fetches.add(messages)
      try {
        for await (const message of messages) {
          left--
          this.asked--
          this.answeredAt = new Date()
          this.receiver.onMessage(message)
        }
        this.answeredAt = new Date()
        this.failures = 0
      } finally {
        this.fetches.delete(messages)
      }
    } catch (error) {
      await this.handleError(error)
    } finally {
      this.asked -= left
    }
  }

  /**
   * Finds out whether an error passes by itself, as when the connection is lost or a cluster elects a leader, and tells the
   * reads if it doesn't
   */
  private async handleError(error: unknown): Promise<void> {
    if (this.isStopped || !this.connection.isUsable) {
      return
    }
    // The next request checks it again. If it's missing, that ends up here with its own error.
    this.consumer = undefined
    const isPassing = error instanceof JetStreamError || mayPass(error)
    if (isPassing && ++this.failures < FAILURES_BEFORE_ERROR) {
      this.logger.debug('A request for messages failed. Asking again.', {
        stream: this.stream,
        consumer: this.name,
        error: serializeError(error)
      })
      await sleep(RETRY_INTERVAL_MS)
      return
    }
    this.receiver.onError(
      isNotFound(error)
        ? new ResourcesNotProvisioned('NatsTransport', [
            describeConsumer(this.stream, this.name)
          ])
        : this.connection.explain(error)
    )
  }

  /**
   * Gets the consumer, once the server has said that it exists
   */
  private async getConsumer(): Promise<Consumer> {
    if (this.consumer) {
      return this.consumer
    }
    this.checking ??= this.findConsumer().finally(() => {
      this.checking = undefined
    })
    return this.checking
  }

  private async findConsumer(): Promise<Consumer> {
    try {
      const info = await this.connection.manager.consumers.info(
        this.stream,
        this.name
      )
      this.consumer = this.connection.client.consumers.getConsumerFromInfo(info)
      this.problem = undefined
      this.answeredAt = new Date()
      return this.consumer
    } catch (error) {
      if (!(error instanceof NatsTransportNotConnected)) {
        const isMissing = isNotFound(error)
        this.problem = {
          since: this.problem?.since ?? new Date(),
          isMissing: isMissing || !!this.problem?.isMissing
        }
      }
      throw error
    }
  }
}
