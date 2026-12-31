import {
  jetstream,
  JetStreamApiCodes,
  JetStreamApiError,
  JetStreamClient,
  JetStreamManager,
  jetstreamManager,
  MsgRequest,
  NextMsgRequest,
  StoredMsg
} from '@nats-io/jetstream'
import {
  connect,
  createInbox,
  errors,
  Msg,
  NatsConnection,
  NodeConnectionOptions
} from '@nats-io/transport-node'
import {
  ConnectionHealth,
  Logger,
  Milliseconds,
  serializeError,
  sleep
} from '@node-ts/bus-core'
import {
  NatsAuthenticationFailed,
  NatsJetStreamNotAvailable,
  NatsPermissionDenied,
  NatsServerTooOld,
  NatsTransportNotConnected
} from './error'
import { NatsPullRequest } from './nats-pull-request'
import { settleWithin } from './settle-within'

/**
 * The oldest server that works: 2.12 added scheduled messages, and 2.12.4 fixed changing a consumer's subjects in a cluster
 */
export const OLDEST_SERVER_VERSION = '2.12.4'

/**
 * How long one request waits for its answer
 */
export const REQUEST_TIMEOUT_MS: Milliseconds = 5_000

/**
 * How long to wait before a request that failed is tried again
 */
export const RETRY_INTERVAL_MS: Milliseconds = 250

/**
 * How long the JetStream API may not answer before a request of `provision()`, `initialize()` or an operator fails. While a
 * cluster elects a leader, it doesn't answer for a moment either.
 */
const API_TIMEOUT_MS: Milliseconds = 10_000

/**
 * The longest `dispose()` waits for the server to answer before it closes the connection
 */
const FLUSH_TIMEOUT_MS: Milliseconds = 3_000

/**
 * The errors of a cluster that can't answer for a moment
 */
const CLUSTER_NOT_AVAILABLE = 10008
const CLUSTER_NOT_LEADER = 10009

/**
 * The error of an account that JetStream isn't enabled for
 */
const { JetStreamNotEnabledForAccount } = JetStreamApiCodes

/**
 * What's told when the connection is lost, and when it's back
 */
export interface NatsConnectionWatcher {
  connectionLost(): void
  connectionRegained(): void
}

export const isApiError = (error: unknown, ...codes: number[]): boolean =>
  error instanceof JetStreamApiError && codes.includes(error.code)

/**
 * Whether no server answered a JetStream request: JetStream is off, a cluster is electing a leader, or for a message, no stream
 * has its subject. The client doesn't export the class.
 */
export const isNotAnswered = (error: unknown): boolean =>
  error instanceof Error && error.name === 'JetStreamNotEnabled'

/**
 * Whether the server said that a consumer, or its stream, doesn't exist
 */
export const isNotFound = (error: unknown): boolean =>
  isApiError(
    error,
    JetStreamApiCodes.ConsumerNotFound,
    JetStreamApiCodes.StreamNotFound
  )

/**
 * Finds the subject that the server refused, in an error of the client or its causes
 */
export const permissionViolationOf = (
  error: unknown
): InstanceType<typeof errors.PermissionViolationError> | undefined => {
  let cause = error
  for (let depth = 0; cause instanceof Error && depth < 5; depth++) {
    if (cause instanceof errors.PermissionViolationError) {
      return cause
    }
    cause = cause.cause
  }
  return undefined
}

/**
 * Whether a request may work if it's tried again: it got no answer, the connection was lost, or no server was ready to
 * answer it. The last is also so if what it's for doesn't exist, which has to be asked for.
 */
export const mayPass = (error: unknown): boolean =>
  !permissionViolationOf(error) &&
  !(error instanceof errors.ClosedConnectionError) &&
  (error instanceof errors.TimeoutError ||
    error instanceof errors.RequestError ||
    isNotAnswered(error) ||
    isApiError(error, CLUSTER_NOT_AVAILABLE, CLUSTER_NOT_LEADER))

/**
 * Compares versions by their first three numbers
 */
const isOlder = (version: string, than: string): boolean => {
  const parse = (text: string) =>
    text.split('.', 3).map(part => Number.parseInt(part, 10))
  const parsed = parse(version)
  for (const [index, wanted] of parse(than).entries()) {
    const found = parsed[index]
    // A version nobody can read is taken for a new one
    if (found === undefined || Number.isNaN(found) || found > wanted) {
      return false
    }
    if (found < wanted) {
      return true
    }
  }
  return false
}

/**
 * The transport's connection to NATS, which the client keeps up and opens again by itself. It knows whether it can be used,
 * and makes requests that wait until it can.
 */
export class NatsTransportConnection {
  private nc: NatsConnection | undefined
  private js: JetStreamClient | undefined
  private jsm: JetStreamManager | undefined
  private lostAt: Date | undefined
  private isDisposed = false
  private readonly watchers: NatsConnectionWatcher[] = []
  /**
   * Those that wait until the connection can be used, or never can again
   */
  private waiting: (() => void)[] = []

  /**
   * @param options the `connection` of the transport's configuration
   * @param inboxPrefix the subjects that answers are sent to, unless the options have one
   * @param hiddenSubjects matches the subjects that hold a return address, whose sender chose it, so they're never logged
   * @param getLogger the transport's logger, which it only has once it's prepared
   */
  constructor(
    private readonly options: NodeConnectionOptions,
    inboxPrefix: string,
    private readonly hiddenSubjects: string,
    private readonly getLogger: () => Logger
  ) {
    this.inboxPrefix = options.inboxPrefix ?? inboxPrefix
  }

  readonly inboxPrefix: string

  /**
   * Has someone told when the connection is lost and when it's back
   */
  watch(watcher: NatsConnectionWatcher): void {
    this.watchers.push(watcher)
  }

  /**
   * Connects, or rejects with no connection left open
   * @throws NatsAuthenticationFailed if the server refuses the credentials
   * @throws NatsServerTooOld if the server lacks what the transport needs
   */
  async connect(): Promise<void> {
    if (this.nc) {
      return
    }
    let nc: NatsConnection
    try {
      nc = await connect({
        timeout: REQUEST_TIMEOUT_MS,
        // Together they find a server that stopped answering in about 15 seconds. By default that takes minutes.
        pingInterval: 5_000,
        maxPingOut: 2,
        maxReconnectAttempts: -1,
        reconnectTimeWait: 500,
        // Otherwise two failed logins, such as while a server restarts, end the connection for good
        ignoreAuthErrorAbort: true,
        ...this.options,
        inboxPrefix: this.inboxPrefix
      })
    } catch (error) {
      throw error instanceof errors.AuthorizationError ||
        error instanceof errors.UserAuthenticationExpiredError
        ? new NatsAuthenticationFailed(error)
        : error
    }
    if (this.isDisposed) {
      await nc.close()
      throw new NatsTransportNotConnected()
    }
    const version = nc.info?.version ?? ''
    if (isOlder(version, OLDEST_SERVER_VERSION)) {
      await nc.close()
      throw new NatsServerTooOld(version, OLDEST_SERVER_VERSION)
    }
    this.nc = nc
    this.js = jetstream(nc)
    // Without the check, which needs a permission that nothing else does
    this.jsm = await jetstreamManager(nc, { checkAPI: false })
    this.lostAt = undefined
    // It only ends with the connection, and handles its own errors
    void this.followStatus(nc)
  }

  /**
   * Whether the server can be sent anything. What the client is given meanwhile is lost.
   */
  get isUsable(): boolean {
    return !!this.nc && !this.nc.isClosed() && !this.lostAt
  }

  /**
   * Whether it was closed, by `dispose()` or for good by the client
   */
  get isClosed(): boolean {
    return this.isDisposed || !!this.nc?.isClosed()
  }

  /**
   * The most bytes that the headers and body of a message can have together
   */
  get maxPayload(): number {
    return this.nc?.info?.max_payload ?? 1024 * 1024
  }

  /**
   * @throws NatsTransportNotConnected if it isn't connected yet, or was closed
   */
  get client(): JetStreamClient {
    this.assertOpen()
    return this.js!
  }

  /**
   * @throws NatsTransportNotConnected if it isn't connected yet, or was closed
   */
  get manager(): JetStreamManager {
    this.assertOpen()
    return this.jsm!
  }

  /**
   * What `bus.health()` shows of the connection
   */
  health(): ConnectionHealth {
    if (!this.nc) {
      return { status: 'unknown' }
    }
    if (this.nc.isClosed() && !this.isDisposed) {
      return {
        status: 'failed',
        since: this.lostAt,
        reason: 'The connection to NATS was closed for good'
      }
    }
    return this.lostAt
      ? {
          status: 'down',
          since: this.lostAt,
          reason: 'Lost the connection to NATS'
        }
      : { status: 'up' }
  }

  /**
   * Waits until the connection can be used
   * @param timeoutMs how long to wait. Without it, for as long as it takes.
   * @returns whether it can be, `false` if the time is up
   * @throws NatsTransportNotConnected if it isn't connected yet, or was closed
   */
  async untilUsable(timeoutMs?: Milliseconds): Promise<boolean> {
    this.assertOpen()
    if (this.isUsable) {
      return true
    }
    let timer: NodeJS.Timeout | undefined
    let resume: () => void
    await new Promise<void>(resolve => {
      resume = resolve
      this.waiting.push(resolve)
      if (timeoutMs !== undefined) {
        timer = setTimeout(resolve, timeoutMs)
      }
    })
    clearTimeout(timer)
    this.waiting = this.waiting.filter(waiting => waiting !== resume)
    this.assertOpen()
    return this.isUsable
  }

  /**
   * Sends a request that only confirms something, such as an ack
   */
  async request(
    subject: string,
    payload: string,
    timeoutMs: Milliseconds
  ): Promise<void> {
    this.assertOpen()
    await this.nc!.request(subject, payload, {
      timeout: Math.max(1, Math.ceil(timeoutMs))
    })
  }

  /**
   * Asks a consumer for messages
   * @param onMessage called with each as it arrives
   * @throws NatsTransportNotConnected if it isn't connected yet, or was closed
   */
  pull(
    stream: string,
    consumer: string,
    count: number,
    onMessage: (message: Msg) => void
  ): NatsPullRequest {
    this.assertOpen()
    return new NatsPullRequest(
      this.nc!,
      createInbox(this.inboxPrefix),
      stream,
      consumer,
      count,
      onMessage
    )
  }

  /**
   * Makes a request to the JetStream API, again if no server answers it, for a while
   * @param call makes the request
   * @throws NatsJetStreamNotAvailable if none does
   * @throws NatsPermissionDenied if the user isn't allowed to
   */
  async callApi<T>(
    call: (manager: JetStreamManager) => Promise<T>
  ): Promise<T> {
    const deadline = performance.now() + API_TIMEOUT_MS
    while (true) {
      const { manager } = this
      try {
        return await call(manager)
      } catch (error) {
        if (this.isClosed) {
          throw new NatsTransportNotConnected()
        }
        if (isApiError(error, JetStreamNotEnabledForAccount)) {
          throw new NatsJetStreamNotAvailable(error)
        }
        if (!mayPass(error)) {
          throw this.explain(error)
        }
        if (performance.now() >= deadline) {
          throw new NatsJetStreamNotAvailable(error)
        }
        await sleep(RETRY_INTERVAL_MS)
      }
    }
  }

  /**
   * Finds the streams that have a subject, or some that a pattern matches
   */
  async findStreams(subject: string): Promise<string[]> {
    return this.callApi(async manager => {
      const streams: string[] = []
      for await (const name of manager.streams.names(subject)) {
        streams.push(name)
      }
      return streams
    })
  }

  /**
   * Gets the first message of a subject in a stream, from a sequence on, or `null` if there's none
   */
  async nextMessage(
    stream: string,
    seq: number,
    subject: string
  ): Promise<StoredMsg | null> {
    const query: NextMsgRequest = { seq, next_by_subj: subject }
    return this.callApi(async manager =>
      // The server takes it, but the client only has the type for its direct API, which needs a setting on the stream
      manager.streams.getMessage(stream, query as unknown as MsgRequest)
    )
  }

  /**
   * Turns the client's error for something the user isn't allowed to do into one that says what to allow
   */
  explain(error: unknown): unknown {
    const violation = permissionViolationOf(error)
    if (!violation) {
      return error
    }
    const isHidden = this.isHidden(violation.subject)
    return new NatsPermissionDenied(
      violation.operation === 'publish' ? 'publish' : 'subscribe',
      isHidden ? this.hiddenSubjects : violation.subject,
      isHidden ? undefined : error
    )
  }

  /**
   * Closes the connection, once what was sent has arrived
   */
  async close(): Promise<void> {
    this.isDisposed = true
    this.resumeWaiting()
    const { nc } = this
    if (!nc || nc.isClosed()) {
      return
    }
    if (!this.lostAt) {
      // Not drain(), which never ends if the server doesn't answer
      await settleWithin(
        nc.flush().catch(() => undefined),
        FLUSH_TIMEOUT_MS
      )
    }
    await nc.close()
  }

  /**
   * Closes the connection at once, so that everything waiting on it rejects
   */
  destroy(): void {
    this.isDisposed = true
    this.resumeWaiting()
    // It only rejects if the connection is closed already
    this.nc?.close().catch(() => undefined)
  }

  private assertOpen(): void {
    if (!this.nc || this.isClosed) {
      throw new NatsTransportNotConnected()
    }
  }

  private isHidden(subject: string): boolean {
    return subject.startsWith(this.hiddenSubjects.slice(0, -1))
  }

  private resumeWaiting(): void {
    const { waiting } = this
    this.waiting = []
    waiting.forEach(resume => resume())
  }

  private async followStatus(nc: NatsConnection): Promise<void> {
    const logger = this.getLogger()
    for await (const status of nc.status()) {
      switch (status.type) {
        case 'disconnect':
          if (this.isClosed) {
            break
          }
          this.lostAt ??= new Date()
          logger.warn('Lost the connection to NATS. Connecting again.')
          this.watchers.forEach(watcher => watcher.connectionLost())
          break
        case 'reconnect':
          this.lostAt = undefined
          logger.info('Connected to NATS again')
          this.watchers.forEach(watcher => watcher.connectionRegained())
          this.resumeWaiting()
          break
        case 'error':
          this.logError(status.error)
          break
        default:
      }
    }
    if (!this.isDisposed) {
      this.lostAt ??= new Date()
      const error = await nc.closed()
      logger.error(
        'The connection to NATS was closed for good. Restart the service to connect again.',
        { error: error ? serializeError(error) : undefined }
      )
      this.watchers.forEach(watcher => watcher.connectionLost())
      this.resumeWaiting()
    }
  }

  private logError(error: Error): void {
    const violation = permissionViolationOf(error)
    if (violation && this.isHidden(violation.subject)) {
      // Whoever sends it gets the error, without the address
      return
    }
    this.getLogger().warn('NATS reported an error', {
      error: serializeError(error)
    })
  }
}
