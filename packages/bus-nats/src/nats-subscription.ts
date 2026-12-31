import { ConsumerInfo } from '@nats-io/jetstream'
import { Msg } from '@nats-io/transport-node'
import {
  Logger,
  Milliseconds,
  ResourcesNotProvisioned,
  serializeError,
  sleep
} from '@node-ts/bus-core'
import { NatsReceiveFailed, NatsTransportNotConnected } from './error'
import {
  isNotFound,
  mayPass,
  NatsTransportConnection,
  RETRY_INTERVAL_MS
} from './nats-connection'
import { NatsPullRequest } from './nats-pull-request'

/**
 * How many requests in a row may fail before the reads are told, which is after about two seconds
 */
const FAILURES_BEFORE_ERROR = 8

/**
 * How often the settings of a consumer are read again while it's received from, since an operator can pause it, and
 * provisioning can change its lease
 */
const CHECK_INTERVAL_MS: Milliseconds = 60_000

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
 * Why a consumer can't be received from
 */
export type NatsConsumerProblem = 'unanswered' | 'missing' | 'paused'

/**
 * Who a subscription tells what it receives
 */
export interface NatsSubscriptionReceiver {
  /**
   * Called with each message as it arrives. It mustn't throw.
   */
  onMessage(message: Msg): void
  /**
   * Called when a request for messages has ended, so there may be reads to ask again for
   */
  onEnded(): void
  /**
   * Called when it can't receive
   */
  onError(error: unknown): void
  /**
   * Called with how long the consumer leaves messages with their receiver, whenever that has been read
   */
  onLease(leaseMs: Milliseconds): void
}

/**
 * Receives from one consumer of the queue. It asks for a number of messages at a time, since a client that asks for more
 * than are being waited for would hold messages that another instance could handle.
 */
export class NatsSubscription {
  /**
   * Since when it can't receive, and why. It's set until the server has answered.
   */
  problem: { since: Date; why: NatsConsumerProblem } | undefined = {
    since: new Date(),
    why: 'unanswered'
  }
  /**
   * When the server last answered for the consumer
   */
  answeredAt: Date | undefined
  /**
   * When the consumer was last found to exist, on the clock of `performance.now()`. It's `undefined` if it has to be asked
   * for again first.
   */
  private checkedAt: number | undefined
  private checking: Promise<void> | undefined
  private isStopped = false
  /**
   * How many messages were asked for and haven't arrived
   */
  private asked = 0
  /**
   * How many requests failed since the last one that didn't
   */
  private failures = 0
  private readonly requests = new Set<NatsPullRequest>()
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
    const requesting = this.request(count).finally(() => {
      this.running.delete(requesting)
      this.receiver.onEnded()
    })
    this.running.add(requesting)
  }

  /**
   * Checks that the consumer exists, so that health shows it before anything is read
   */
  async check(): Promise<void> {
    try {
      await this.findConsumer()
    } catch {
      // The next read reports it
    }
  }

  /**
   * Ends what it has asked for. The client can't tell when the server lost a request, such as with its connection.
   */
  close(): void {
    this.requests.forEach(request => request.close())
  }

  /**
   * Stops receiving, and waits for the messages that are on their way
   */
  async stop(): Promise<void> {
    this.isStopped = true
    this.requests.forEach(request => {
      // It never rejects
      void request.drain()
    })
    await Promise.all(this.running)
  }

  private async request(count: number): Promise<void> {
    let request: NatsPullRequest | undefined
    try {
      if (this.checkedAt === undefined) {
        await this.findConsumer()
      }
      if (this.isStopped || !this.connection.isUsable) {
        return
      }
      request = this.connection.pull(this.stream, this.name, count, message => {
        this.asked--
        this.answeredAt = new Date()
        this.receiver.onMessage(message)
      })
      this.requests.add(request)
      const error = await request.ended
      if (error) {
        throw error
      }
      this.answeredAt = new Date()
      this.failures = 0
      this.checkAgain()
    } catch (error) {
      await this.handleError(error)
    } finally {
      this.asked -= request ? request.left : count
      if (request) {
        this.requests.delete(request)
      }
    }
  }

  /**
   * Reads the consumer's settings again once in a while, and as long as it's paused. Nothing waits for it.
   */
  private checkAgain(): void {
    const isDue =
      this.problem !== undefined ||
      performance.now() - (this.checkedAt ?? 0) >= CHECK_INTERVAL_MS
    if (isDue && !this.isStopped && this.connection.isUsable) {
      // It handles its own errors
      void this.check()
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
    this.checkedAt = undefined
    const isPassing = error instanceof NatsReceiveFailed || mayPass(error)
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
   * Asks the server for the consumer, once for all that wait for it
   */
  private async findConsumer(): Promise<void> {
    this.checking ??= this.readConsumer().finally(() => {
      this.checking = undefined
    })
    await this.checking
  }

  private async readConsumer(): Promise<void> {
    try {
      const info = await this.connection.manager.consumers.info(
        this.stream,
        this.name
      )
      this.checkedAt = performance.now()
      this.answeredAt = new Date()
      if (info.paused) {
        this.setProblem('paused')
      } else {
        this.problem = undefined
      }
      this.receiver.onLease(ackWaitOf(info))
    } catch (error) {
      // One that's being received from is only known to have a problem if the server says so
      const isKnown = isNotFound(error) || this.checkedAt === undefined
      if (isKnown && !(error instanceof NatsTransportNotConnected)) {
        this.checkedAt = undefined
        // Until it's found, one that was missing still is
        this.setProblem(
          isNotFound(error) || this.problem?.why === 'missing'
            ? 'missing'
            : 'unanswered'
        )
      }
      throw error
    }
  }

  private setProblem(why: NatsConsumerProblem): void {
    this.problem = { since: this.problem?.since ?? new Date(), why }
  }
}
