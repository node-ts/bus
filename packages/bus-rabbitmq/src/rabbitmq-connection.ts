import {
  ConnectionHealth,
  Logger,
  Milliseconds,
  serializeError
} from '@node-ts/bus-core'
import {
  Channel,
  ChannelModel,
  ConfirmChannel,
  connect,
  RecoveringChannelModel
} from 'amqplib'
import { EventEmitter } from 'events'
import { codeOf, ignoreIllegalOperation } from './broker-error'
import { RabbitMqConnectionRecoveryFailed } from './error'
import { explainError } from './explain-error'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import { settleBy } from './settle-by'

/**
 * Emitted once the connection is given up on
 */
const GAVE_UP = 'gave-up'

/**
 * Checks that a new connection stays open for a round trip. amqplib only listens for it to close a moment after it opens,
 * so if the broker closes it in the same read, amqplib keeps it and never reconnects.
 * @throws if it closed, so that amqplib connects again
 */
const assertConnectionOpen = async (
  connection: ChannelModel
): Promise<void> => {
  let isClosed = false
  connection.once('close', () => (isClosed = true))
  // Nothing else listens yet, and an error without a listener crashes the process
  connection.on('error', () => undefined)
  // Fails if it had already closed
  const channel = await connection.createChannel()
  channel.on('error', () => undefined)
  // Not awaited, since it never settles if the connection is lost meanwhile
  channel.close().catch(() => undefined)
  if (isClosed) {
    throw new Error('RabbitMQ closed the connection as it was opened')
  }
}

/**
 * How amqplib's error starts when RabbitMQ refuses the virtual host. It leaves out the reason that RabbitMQ gave.
 */
const VIRTUAL_HOST_REFUSED = 'Expected ConnectionOpenOk'

/**
 * Says which setting to check when the transport can't connect, without the user and password in it
 */
const summarizeFailure = (connectionString: string, error: unknown): string => {
  const failure = "RabbitMqTransport can't connect to RabbitMQ"
  const url = URL.canParse(connectionString)
    ? new URL(connectionString)
    : undefined
  // With a password such as `123/x`, the URL ends at the slash, and what's before it would be shown as the port
  if (!url || `${url.pathname}${url.search}${url.hash}`.includes('@')) {
    return `${failure}. Check that its \`connectionString\` setting is a valid URL, with characters such as # and / in the password percent-encoded`
  }
  const { hostname, port, protocol } = url
  const at = hostname
    ? ` at ${hostname}:${port || (protocol === 'amqps:' ? 5671 : 5672)}`
    : ''
  const { message } = (error ?? {}) as { message?: unknown }
  return typeof message === 'string' && message.startsWith(VIRTUAL_HOST_REFUSED)
    ? `${failure}${at}. Check that the virtual host in its \`connectionString\` setting exists, and that the user has access to it`
    : `${failure}${at}. Check its \`connectionString\` setting`
}

/**
 * What's told when the connection is lost or blocked: the publisher that sends on it
 */
export interface RabbitMqConnectionWatcher {
  connectionClosedByBroker(error: Error & { code: number }): void
  setBlocked(isBlocked: boolean): void
  connectionLost(): void
  connectionRestored(): void
}

/**
 * Closes a channel without waiting, since amqplib never settles that if the connection is lost or blocked meanwhile
 */
export const abandonChannel = (channel: Channel): void => {
  channel.close().catch(() => undefined)
}

/**
 * The connection to the broker. amqplib reconnects it with backoff when it's lost, but doesn't reopen its channels or
 * consumers. Whoever recovers those waits here between attempts, so that every wait ends as soon as the connection is
 * back, is given up on or closes.
 *
 * Once it's given up on, `failure` says why, and nothing on it can be recovered.
 */
export class RabbitMqConnection {
  private connection: ChannelModel | RecoveringChannelModel | undefined
  /**
   * Destroys every socket it opened when it's aborted, including one that's still connecting. amqplib passes its signal to
   * Node.js.
   */
  private sockets = new AbortController()
  private hasStartedClosing = false
  private gaveUpWith: RabbitMqConnectionRecoveryFailed | undefined
  /**
   * When and why it was lost, until it's made again
   */
  private lost: { since: Date; code?: string | undefined } | undefined
  /**
   * How many times it reconnected, to tell whether it did during a wait
   */
  private reconnectCount = 0
  /**
   * Ends each wait before a recovery attempt. Several can be waiting at the same time.
   */
  private readonly delays = new Set<() => void>()
  private readonly events = new EventEmitter()

  /**
   * @param configuration where to connect to, and the queue name that the connection is named after
   * @param recovery how to reconnect, which recovering a channel or consumer follows too
   * @param logger the transport's logger
   */
  constructor(
    private readonly configuration: RabbitMqTransportConfiguration,
    readonly recovery: Required<RabbitMqConnectionRecoveryConfiguration>,
    private readonly logger: Logger
  ) {}

  /**
   * Whether the transport is disconnecting
   */
  get isClosing(): boolean {
    return this.hasStartedClosing
  }

  /**
   * Why it was given up on, if it was
   */
  get failure(): RabbitMqConnectionRecoveryFailed | undefined {
    return this.gaveUpWith
  }

  /**
   * What's wrong with it, or `undefined` if nothing is
   */
  get problem(): ConnectionHealth | undefined {
    if (this.failure) {
      return {
        status: 'failed',
        ...this.lost,
        reason: 'Gave up on the connection to RabbitMQ'
      }
    }
    return (
      this.lost && {
        status: 'down',
        ...this.lost,
        reason: 'Lost the connection to RabbitMQ'
      }
    )
  }

  /**
   * Whether it was made, and isn't closing. It may have been lost since.
   */
  get isOpened(): boolean {
    return !!this.connection && !this.isClosing
  }

  /**
   * Whether a lost channel or consumer can still be recovered on it
   */
  get isRecoverable(): boolean {
    return !this.isClosing && !this.failure
  }

  /**
   * Connects. If the broker can't be reached, it fails instead of trying again.
   * @param watcher what to tell about the connection
   * @throws the error of amqplib or Node.js if it can't connect, with what to check in its message and `help`
   */
  async open(watcher: RabbitMqConnectionWatcher): Promise<void> {
    this.hasStartedClosing = false
    this.gaveUpWith = undefined
    this.lost = undefined
    this.sockets = new AbortController()
    try {
      this.connection = await this.connect(watcher)
    } catch (error) {
      explainError(error, () => ({
        summary: summarizeFailure(this.configuration.connectionString, error),
        help: 'Check that RabbitMQ is running, and the host, port, user, password and virtual host in the `connectionString` setting of RabbitMqTransport'
      }))
      throw error
    }
  }

  /**
   * Has every recovery end, while the connection is still open for what has to be sent before it closes
   */
  startClosing(): void {
    this.hasStartedClosing = true
    this.endDelays()
  }

  /**
   * Closes the connection, if there is one. If the broker doesn't answer in time, or is still being connected to, its
   * socket is destroyed, since it would keep the process running.
   * @param deadline when to stop waiting for the broker, as a timestamp in milliseconds
   * @param signal aborted once the bus doesn't wait for this any more
   */
  async close(deadline: number, signal?: AbortSignal): Promise<void> {
    if (this.connection) {
      await settleBy(
        this.connection.close().catch(ignoreIllegalOperation),
        deadline,
        signal
      )
    }
    this.destroy()
  }

  /**
   * Destroys the connection at once, or its socket if it's still being connected
   */
  destroy(): void {
    this.startClosing()
    // Or amqplib takes the connection for lost, and makes others that keep the process running
    this.connection?.close().catch(() => undefined)
    this.sockets.abort()
  }

  async createChannel(): Promise<Channel> {
    return this.connection!.createChannel()
  }

  async createConfirmChannel(): Promise<ConfirmChannel> {
    return this.connection!.createConfirmChannel()
  }

  /**
   * Opens a channel for requests the broker may refuse by closing it, so the transport's own channel stays open
   */
  async openCheckChannel(): Promise<Channel> {
    const channel = await this.createChannel()
    // The request that made the broker close the channel rejects with the same error
    channel.on('error', () => undefined)
    return channel
  }

  /**
   * Has a listener called if the connection is given up on
   * @returns removes the listener
   */
  onGaveUp(listener: () => void): () => void {
    this.events.on(GAVE_UP, listener)
    return () => this.events.off(GAVE_UP, listener)
  }

  /**
   * Stops using the connection for good, because it, or a channel on it, can't be recovered
   * @param error why, if it's known
   */
  giveUp(error: unknown): void {
    if (this.gaveUpWith) {
      return
    }
    this.gaveUpWith = new RabbitMqConnectionRecoveryFailed(error)
    this.setLost(error)
    this.logger.error(
      'Unable to recover the connection to RabbitMQ. No more messages will be sent or received',
      { error: serializeError(error) }
    )
    this.events.emit(GAVE_UP)
    this.endDelays()
  }

  /**
   * Waits after a failed recovery attempt, for longer after each one, or until the connection is back if it's lost
   * @param attempt the number of the attempt that failed, from 1
   * @returns the number of the next attempt, which starts again if the connection was made again meanwhile
   */
  async waitBeforeRecovering(attempt: number): Promise<number> {
    const { initialDelay, factor, maxDelay } = this.recovery
    const { reconnectCount } = this
    await this.waitFor(
      Math.min(maxDelay, initialDelay * factor ** (attempt - 1))
    )
    return reconnectCount === this.reconnectCount ? attempt + 1 : 1
  }

  /**
   * Waits, unless the connection comes back, closes or is given up on first
   * @param signal ends the wait too
   */
  async waitFor(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return
    }
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timeout)
        this.delays.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timeout = setTimeout(done, delay)
      this.delays.add(done)
      signal?.addEventListener('abort', done)
    })
  }

  private setLost(error: unknown): void {
    this.lost = {
      since: this.lost?.since ?? new Date(),
      code: codeOf(error) ?? this.lost?.code
    }
  }

  private endDelays(): void {
    this.delays.forEach(endDelay => endDelay())
  }

  private async connect(
    watcher: RabbitMqConnectionWatcher
  ): Promise<ChannelModel | RecoveringChannelModel> {
    const socketOptions = {
      signal: this.sockets.signal,
      // Otherwise a small packet, such as an ack, waits for the broker's delayed acknowledgement of the one before
      noDelay: true,
      clientProperties: { connection_name: this.configuration.queueName }
    }

    if (!this.recovery.enabled) {
      const connection = await connect(
        this.configuration.connectionString,
        socketOptions
      )
      connection.on('error', error =>
        this.logger.warn('RabbitMQ connection error', {
          error: serializeError(error)
        })
      )
      connection.on('close', error => {
        if (!this.isClosing) {
          this.giveUp(error)
        }
      })
      this.watch(connection, watcher)
      return connection
    }

    const { initialDelay, maxDelay, factor, jitter, maxRetries } = this.recovery
    const connection = await connect(this.configuration.connectionString, {
      ...socketOptions,
      recovery: {
        initialDelay,
        maxDelay,
        factor,
        jitter,
        maxRetries,
        // Keep failing fast if the broker can't be reached on startup
        initialMaxRetries: 0,
        setup: assertConnectionOpen
      }
    })
    connection.on('error', error =>
      this.logger.warn('RabbitMQ connection error', {
        error: serializeError(error)
      })
    )
    connection.on('disconnect', error => {
      this.setLost(error)
      this.logger.warn('Lost connection to RabbitMQ, reconnecting', {
        error: serializeError(error)
      })
    })
    connection.on('reconnect-scheduled', ({ attempt, delay, error }) =>
      this.logger.debug('Reconnecting to RabbitMQ', {
        attempt,
        delay,
        error: serializeError(error)
      })
    )
    connection.on('connect', () => {
      this.lost = undefined
      this.logger.info('Reconnected to RabbitMQ')
      // What was being waited for may have been fixed with the connection
      this.reconnectCount++
      this.endDelays()
    })
    connection.on('reconnect-failed', error => this.giveUp(error))
    this.watch(connection, watcher)
    return connection
  }

  /**
   * Tells the watcher what happens to the connection
   */
  private watch(
    connection: ChannelModel | RecoveringChannelModel,
    watcher: RabbitMqConnectionWatcher
  ): void {
    connection.on('error', (error: Error & { code?: unknown }) => {
      // Only the broker's errors have a number. A reset socket's code is 'ECONNRESET'. amqplib emits no error for 320, an
      // operator or a stopping broker, which no message causes.
      if (typeof error.code === 'number') {
        watcher.connectionClosedByBroker(error as Error & { code: number })
      }
    })
    connection.on('blocked', (reason: string) => {
      this.logger.warn(
        'RabbitMQ stopped reading from the connection, so sends wait until it reads again',
        { reason }
      )
      watcher.setBlocked(true)
    })
    connection.on('unblocked', () => {
      this.logger.info('RabbitMQ is reading from the connection again')
      watcher.setBlocked(false)
    })
    // A connection that recovers emits 'disconnect' when it's lost, and one that doesn't emits 'close'
    connection.on('disconnect', () => watcher.connectionLost())
    connection.on('close', () => watcher.connectionLost())
    connection.on('connect', () => watcher.connectionRestored())
  }
}
