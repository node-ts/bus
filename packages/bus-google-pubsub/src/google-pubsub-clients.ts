import { PubSub, v1 } from '@google-cloud/pubsub'
import { Milliseconds } from '@node-ts/bus-core'
import {
  GooglePubSubCredentialsMissing,
  GooglePubSubOperationTimedOut,
  GooglePubSubProjectMissing,
  GooglePubSubTransportDisposed
} from './error'
import {
  explainError,
  hasCode,
  isConnectionProblem,
  StatusCode
} from './pubsub-error'

/**
 * The parts of a `PubSub` client that the transport uses. It's typed by these, so that one from another copy or version of the
 * package can be passed too.
 */
export type PubSubClient = Pick<
  PubSub,
  'getClientConfig' | 'isEmulator' | 'projectId'
>

/**
 * How many subscriptions are polled on each connection. Google allows 100 requests at a time on one, and lets the others
 * wait.
 */
const POLLS_PER_CONNECTION = 80

/**
 * How long gRPC waits at the most before it tries to connect again. Its default is 2 minutes.
 */
const MAX_RECONNECT_DELAY_MS: Milliseconds = 5_000

/**
 * How long to wait for the emulator to answer its first administration request. Unlike the service, it has no quotas.
 */
const EMULATOR_STARTUP_TIMEOUT_MS: Milliseconds = 5_000

/**
 * How long before its limit a request stops trying again, so that it rejects with what went wrong rather than that it took
 * too long
 */
const LAST_ANSWER_MS: Milliseconds = 200

/**
 * What another try can fix. Anything but these says something about the request.
 */
const RETRIED_CODES = [
  StatusCode.DeadlineExceeded,
  StatusCode.ResourceExhausted,
  StatusCode.Aborted,
  StatusCode.Internal,
  StatusCode.Unavailable
]

/**
 * What `PubSub.projectId` is until it's known
 */
const UNKNOWN_PROJECT = '{{projectId}}'

/**
 * What a request to Pub/Sub is made with
 */
export interface RequestOptions {
  timeout: Milliseconds
  retry: {
    retryCodes: number[]
    backoffSettings: {
      initialRetryDelayMillis: number
      retryDelayMultiplier: number
      maxRetryDelayMillis: number
      initialRpcTimeoutMillis: number
      rpcTimeoutMultiplier: number
      maxRpcTimeoutMillis: number
      totalTimeoutMillis: number
    }
  } | null
  signal: AbortSignal
}

interface Clients {
  publisher: v1.PublisherClient
  subscriber: v1.SubscriberClient
}

interface Closeable {
  close(): Promise<void>
}

/**
 * Has the connections to Pub/Sub, and every request that's made on them, so that they can all be ended.
 *
 * It uses the generated clients, with the configuration that `PubSub` works out, since those can end a request.
 */
export class GooglePubSubClients {
  readonly isEmulator: boolean
  private readonly pubsub: PubSubClient
  private project: string | undefined
  private clients: Clients | undefined
  private config: ConstructorParameters<typeof v1.SubscriberClient>[0]
  private readonly pollers: v1.SubscriberClient[] = []
  private bulkPoller: v1.SubscriberClient | undefined
  private readonly pending = new Set<Promise<unknown>>()
  private readonly controllers = new Set<AbortController>()
  private readonly closed = new AbortController()
  private lastAnswerAt: Date | undefined

  /**
   * @param projectId the project it's configured with, if any
   * @param pubsub the application's own client, which isn't closed
   */
  constructor(projectId: string | undefined, pubsub?: PubSubClient) {
    const { PUBSUB_PROJECT_ID, GOOGLE_CLOUD_PROJECT } = process.env
    const given = pubsub?.projectId
    this.project =
      projectId ||
      (given === UNKNOWN_PROJECT ? undefined : given) ||
      PUBSUB_PROJECT_ID ||
      GOOGLE_CLOUD_PROJECT ||
      undefined
    this.pubsub =
      pubsub ?? new PubSub(this.project ? { projectId: this.project } : {})
    this.isEmulator = this.pubsub.isEmulator
  }

  /**
   * When Pub/Sub last answered a request, other than that it couldn't
   */
  get answeredAt(): Date | undefined {
    return this.lastAnswerAt
  }

  /**
   * Whether the project is known, which it may only be once it's connected
   */
  get hasProject(): boolean {
    return this.project !== undefined
  }

  /**
   * The project of the topics and subscriptions
   * @throws GooglePubSubProjectMissing if it isn't known
   */
  get projectId(): string {
    if (!this.project) {
      throw new GooglePubSubProjectMissing()
    }
    return this.project
  }

  /**
   * Whether the connections were closed, so that every request rejects
   */
  get isClosed(): boolean {
    return this.closed.signal.aborted
  }

  get publisher(): v1.PublisherClient {
    return this.connected.publisher
  }

  get subscriber(): v1.SubscriberClient {
    return this.connected.subscriber
  }

  private get connected(): Clients {
    if (!this.clients || this.closed.signal.aborted) {
      throw new GooglePubSubTransportDisposed()
    }
    return this.clients
  }

  /**
   * Reads the credentials and creates the clients. They connect when they make their first request.
   * @throws GooglePubSubProjectMissing if nothing says what the project is
   * @throws GooglePubSubCredentialsMissing if there are no credentials
   */
  async connect(): Promise<void> {
    if (this.clients) {
      return
    }
    try {
      this.config = {
        ...(await this.unlessClosed(this.pubsub.getClientConfig())),
        'grpc.max_reconnect_backoff_ms': MAX_RECONNECT_DELAY_MS,
        // Otherwise clients share a connection, and polls would keep other requests waiting
        'grpc.use_local_subchannel_pool': 1
      }
    } catch (error) {
      throw toConnectError(error)
    }
    this.project ??= this.config?.projectId || undefined
    if (!this.project) {
      throw new GooglePubSubProjectMissing()
    }
    const publisher = new v1.PublisherClient(this.config)
    const subscriber = new v1.SubscriberClient(this.config)
    try {
      await this.open(publisher)
      await this.open(subscriber)
    } catch (error) {
      await closeAll([publisher, subscriber])
      throw error
    }
    this.clients = { publisher, subscriber }
  }

  /**
   * Creates the clients that a number of subscriptions are polled with, which are kept until it's closed
   */
  async openPollers(subscriptionCount: number): Promise<void> {
    while (this.pollers.length * POLLS_PER_CONNECTION < subscriptionCount) {
      this.pollers.push(await this.openPoller())
    }
    this.bulkPoller ??= await this.openPoller()
  }

  /**
   * Gets the client to poll with for many messages at once. It has a connection of its own, which it only makes for its first
   * request, so that large answers don't keep other requests waiting.
   */
  get readAheadPoller(): v1.SubscriberClient {
    return this.bulkPoller!
  }

  /**
   * Gets the client to poll a subscription with
   * @param index which of the subscriptions it is
   */
  pollerFor(index: number): v1.SubscriberClient {
    return this.pollers[Math.floor(index / POLLS_PER_CONNECTION)]
  }

  /**
   * Creates or checks resources. On the emulator, give a first connection failure a shorter deadline and name its
   * address. Once it has answered, ordinary request deadlines and retries apply.
   */
  async administrationRequest<T>(
    operation: string,
    timeoutMs: Milliseconds,
    request: (options: RequestOptions) => Promise<T>
  ): Promise<T> {
    const isEmulatorStartup = this.isEmulator && !this.answeredAt
    try {
      return await this.request(
        operation,
        isEmulatorStartup
          ? Math.min(timeoutMs, EMULATOR_STARTUP_TIMEOUT_MS)
          : timeoutMs,
        request
      )
    } catch (error) {
      if (
        isEmulatorStartup &&
        !this.answeredAt &&
        (error instanceof GooglePubSubOperationTimedOut ||
          hasCode(error, StatusCode.DeadlineExceeded, StatusCode.Unavailable))
      ) {
        const host = this.config?.servicePath
        const port = this.config?.port
        const address = host
          ? `${host}${port === undefined ? '' : `:${port}`}`
          : 'the configured endpoint'
        throw explainError(
          error,
          `Check PUBSUB_EMULATOR_HOST (emulator address: ${address}) or the client's endpoint, and make sure the emulator is running`
        )
      }
      throw error
    }
  }

  /**
   * Makes a request, which ends when its time is up or the transport is closed
   * @param operation what it's for, for the error, such as `acknowledge the message`
   * @param timeoutMs how long it may take, with every try
   * @param request makes it, with the options it's given
   * @param options whether to try again when that may help, and what else can end it
   * @throws GooglePubSubOperationTimedOut if it takes longer
   * @throws GooglePubSubTransportDisposed if the transport is closed first
   */
  async request<T>(
    operation: string,
    timeoutMs: Milliseconds,
    request: (options: RequestOptions) => Promise<T>,
    {
      retries = true,
      controller = new AbortController()
    }: { retries?: boolean; controller?: AbortController } = {}
  ): Promise<T> {
    if (this.closed.signal.aborted) {
      throw new GooglePubSubTransportDisposed()
    }
    // One of its own for each request, since listeners of a signal that lives as long as the transport add up
    this.controllers.add(controller)
    let isOutOfTime = false
    const timer = setTimeout(() => {
      isOutOfTime = true
      controller.abort()
    }, timeoutMs)
    const answer = request({
      ...(retries
        ? tryAgainFor(Math.max(1, timeoutMs - LAST_ANSWER_MS))
        : { timeout: timeoutMs, retry: null }),
      signal: controller.signal
    })
    this.pending.add(answer)
    try {
      const response = await answer
      this.lastAnswerAt = new Date()
      return response
    } catch (error) {
      if (!isConnectionProblem(error)) {
        this.lastAnswerAt = new Date()
      }
      if (this.closed.signal.aborted) {
        throw new GooglePubSubTransportDisposed()
      }
      throw isOutOfTime
        ? new GooglePubSubOperationTimedOut(operation, timeoutMs)
        : error
    } finally {
      clearTimeout(timer)
      this.pending.delete(answer)
      this.controllers.delete(controller)
    }
  }

  /**
   * Waits for the requests that were made, then closes the connections
   */
  async close(): Promise<void> {
    await Promise.allSettled(this.pending)
    await this.destroy()
  }

  /**
   * Ends every request, and closes the connections at once. What's asked for later rejects.
   */
  async destroy(): Promise<void> {
    if (this.closed.signal.aborted) {
      return
    }
    this.closed.abort()
    // Closing a client waits for its requests
    this.controllers.forEach(controller => controller.abort())
    await closeAll([
      ...(this.clients
        ? [this.clients.publisher, this.clients.subscriber]
        : []),
      ...this.pollers,
      ...(this.bulkPoller ? [this.bulkPoller] : [])
    ])
  }

  private async openPoller(): Promise<v1.SubscriberClient> {
    const poller = new v1.SubscriberClient(this.config)
    try {
      await this.open(poller)
    } catch (error) {
      // Not kept, since the next start would use it without its credentials
      await closeAll([poller])
      throw error
    }
    return poller
  }

  /**
   * Waits until a client has read its credentials. If that failed later, during a request, nothing would handle its error.
   */
  private async open(client: {
    initialize(): Promise<unknown>
  }): Promise<void> {
    try {
      await this.unlessClosed(client.initialize())
    } catch (error) {
      throw toConnectError(error)
    }
  }

  /**
   * Waits for what can't be ended, such as looking for credentials, only until the transport is closed
   */
  private async unlessClosed<T>(work: Promise<T>): Promise<T> {
    const { signal } = this.closed
    let onClosed: () => void = () => undefined
    const closing = new Promise<never>((_, reject) => {
      onClosed = () => reject(new GooglePubSubTransportDisposed())
      signal.addEventListener('abort', onClosed)
      if (signal.aborted) {
        onClosed()
      }
    })
    try {
      return await Promise.race([work, closing])
    } finally {
      signal.removeEventListener('abort', onClosed)
    }
  }
}

const tryAgainFor = (
  totalMs: Milliseconds
): Pick<RequestOptions, 'timeout' | 'retry'> => ({
  timeout: totalMs,
  retry: {
    retryCodes: RETRIED_CODES,
    backoffSettings: {
      initialRetryDelayMillis: 100,
      retryDelayMultiplier: 2,
      maxRetryDelayMillis: 5_000,
      initialRpcTimeoutMillis: totalMs,
      rpcTimeoutMultiplier: 1,
      maxRpcTimeoutMillis: totalMs,
      totalTimeoutMillis: totalMs
    }
  }
})

/**
 * Tells what Google's client is missing. It only says so in its text.
 */
const toConnectError = (error: unknown): unknown => {
  const text = String((error as { message?: unknown } | undefined)?.message)
  if (/unable to detect a project id/i.test(text)) {
    return new GooglePubSubProjectMissing({ cause: error })
  }
  return /could not load the default credentials|unable to read the credential file/i.test(
    text
  )
    ? new GooglePubSubCredentialsMissing({ cause: error })
    : error
}

const closeAll = async (clients: Closeable[]): Promise<void> => {
  await Promise.allSettled(clients.map(async client => client.close()))
}
