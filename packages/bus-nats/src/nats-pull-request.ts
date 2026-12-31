import { Msg, NatsConnection, Subscription } from '@nats-io/transport-node'
import { Milliseconds } from '@node-ts/bus-core'
import { NatsReceiveFailed } from './error'

/**
 * How long a request waits on the server for messages. Once it ends, the next one finds out whether the consumer can still
 * be read, such as after a cluster lost most of its servers.
 */
const EXPIRES_MS: Milliseconds = 10_000

/**
 * How often the server says that a request is still waiting. It can't be more than half of `EXPIRES_MS`.
 */
const HEARTBEAT_MS: Milliseconds = 5_000

/**
 * How many heartbeats in a row can be missing before the server is taken not to answer
 */
const MISSED_HEARTBEATS = 2

const NANOS_PER_MS = 1_000_000

/**
 * The statuses that the server ends or accompanies a request with
 */
const HEARTBEAT = 100
const NO_MESSAGES = 404
const EXPIRED = 408

/**
 * One request to a consumer for a number of messages. It's made here and not with the client's `fetch()`, which can only be
 * stopped by dropping the messages that are on their way.
 */
export class NatsPullRequest {
  /**
   * How many messages were asked for and haven't arrived
   */
  left: number
  /**
   * Settles once no more messages arrive, with what went wrong if anything did
   */
  readonly ended: Promise<unknown>
  private readonly subscription: Subscription
  private readonly monitor: NodeJS.Timeout
  private end: (error?: unknown) => void
  private heardAt = performance.now()

  /**
   * @param nc the connection, which must be usable
   * @param inbox a subject of its own that the messages are sent to
   * @param stream the name of the stream
   * @param consumer the name of the consumer
   * @param count how many messages to ask for
   * @param onMessage called with each message as it arrives
   */
  constructor(
    nc: NatsConnection,
    private readonly inbox: string,
    stream: string,
    consumer: string,
    count: number,
    private readonly onMessage: (message: Msg) => void
  ) {
    this.left = count
    this.ended = new Promise(resolve => {
      this.end = resolve
    })
    this.subscription = nc.subscribe(inbox, {
      callback: (error, message) =>
        error ? this.finish(error) : this.receive(message)
    })
    this.monitor = setInterval(() => this.checkHeartbeats(), HEARTBEAT_MS)
    // Also when the connection is closed under it
    void this.subscription.closed.then(() => this.finish())
    nc.publish(
      `$JS.API.CONSUMER.MSG.NEXT.${stream}.${consumer}`,
      JSON.stringify({
        batch: count,
        expires: EXPIRES_MS * NANOS_PER_MS,
        idle_heartbeat: HEARTBEAT_MS * NANOS_PER_MS
      }),
      { reply: inbox }
    )
  }

  /**
   * Ends it at once, for when its connection was lost, and what the server had sent with it
   */
  close(): void {
    this.finish()
  }

  /**
   * Has the server send nothing more, and still takes what it has sent
   */
  async drain(): Promise<void> {
    if (this.subscription.isClosed()) {
      return
    }
    try {
      await this.subscription.drain()
    } catch {
      // The connection was closed
    }
    this.finish()
  }

  private receive(message: Msg): void {
    this.heardAt = performance.now()
    if (message.subject === this.inbox) {
      this.handleStatus(message)
      return
    }
    this.left--
    this.onMessage(message)
    if (this.left <= 0) {
      this.finish()
    }
  }

  private handleStatus({ headers }: Msg): void {
    const { code = 0, description = '' } = headers ?? {}
    if (code === HEARTBEAT) {
      return
    }
    this.finish(
      code === EXPIRED || code === NO_MESSAGES
        ? undefined
        : new NatsReceiveFailed(`${code} ${description}`.trim())
    )
  }

  private checkHeartbeats(): void {
    const isSilent = () =>
      performance.now() - this.heardAt >= MISSED_HEARTBEATS * HEARTBEAT_MS
    if (!isSilent()) {
      return
    }
    // If the process was busy, what has arrived meanwhile is read before this
    setImmediate(() => {
      if (isSilent()) {
        this.finish(new NatsReceiveFailed('the server stopped answering'))
      }
    })
  }

  private finish(error?: unknown): void {
    clearInterval(this.monitor)
    if (!this.subscription.isClosed()) {
      this.subscription.unsubscribe()
    }
    this.end(error)
  }
}
