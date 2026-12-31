import {
  closeOrDestroy,
  Logger,
  Milliseconds,
  serializeError,
  sleep
} from '@node-ts/bus-core'
import { createPool, Pool, PoolConnection, PoolOptions } from 'mysql2/promise'
import { connect, Socket } from 'node:net'
import { explainError } from './explain-error'
import {
  begin,
  COMMIT,
  ErrorNumber,
  hasErrorNumber,
  isReadOnlyError,
  MYSQL_PERSISTENCE_NAME,
  ROLLBACK,
  run
} from './mysql-sql'

/**
 * How long a connection is silent before TCP keepalive checks that the database's host still knows it. Without a delay,
 * it's the system's, which is two hours on most.
 */
const KEEP_ALIVE_DELAY_MS: Milliseconds = 10_000

/**
 * How long the database gets to close a connection that was ended. Nothing waits for an answer on it by then.
 */
const CLOSE_TIMEOUT_MS: Milliseconds = 1_000

/**
 * How many times a transaction of the persistence itself is tried when it keeps deadlocking
 */
const MAX_TRIES = 10

/**
 * The longest wait before such a transaction is tried again
 */
const MAX_RETRY_DELAY_MS: Milliseconds = 200

/**
 * What the driver gives a function that creates its sockets. Its types don't have it.
 */
interface StreamOptions {
  config: {
    socketPath?: string
    host: string
    port: number
    enableKeepAlive: boolean
    keepAliveInitialDelay: number
  }
}

/**
 * Whether a connection URI can't be read as it was meant, because of a character in the password that has to be
 * percent-encoded. With a password such as `123/x`, the URL ends at the slash, and what's before it would be the port.
 */
const isMisread = (uri: string): boolean => {
  if (!URL.canParse(uri)) {
    return true
  }
  const { pathname, search, hash } = new URL(uri)
  return `${pathname}${search}${hash}`.includes('@')
}

const HELP =
  'Check that the database is running, and the host, port, user, password and database in the `connection` setting of MysqlPersistence, or of the pool it is given'

/**
 * The pool of the persistence, which it either makes or is given
 */
export class MysqlConnections {
  private readonly pool: Pool
  private readonly sockets = new Set<Socket>()
  /**
   * The connections whose errors are logged. A connection with an error that nothing listens for ends the process.
   */
  private readonly watched = new WeakSet<object>()
  /**
   * The connections that nothing uses now
   */
  private readonly idle = new WeakSet<object>()
  private isDestroyed = false

  /**
   * @param settings the settings of the pool it makes
   * @param logger returns the persistence's logger, which it doesn't have until it's prepared
   * @param pool a pool to use instead
   * @throws the error of the driver if the connection URI isn't valid, with what to check in its message and `help`
   */
  constructor(
    private readonly settings: PoolOptions,
    private readonly logger: () => Logger | undefined,
    pool?: Pool
  ) {
    try {
      this.pool = pool ?? createPool(this.track(settings))
    } catch (error) {
      this.explain(error)
      throw error
    }
    if (!pool) {
      this.pool.on('connection', connection =>
        // The pool gives this event the connection itself, not the one with promises that its types say
        this.watch(connection as unknown as PoolConnection['connection'])
      )
    }
    this.pool.on('release', connection => this.idle.add(connection))
    this.pool.on('acquire', connection => this.idle.delete(connection))
  }

  /**
   * Takes a connection out of the pool, which the caller releases or destroys
   * @throws the error of the driver or Node.js if it can't connect, with what to check in its message and `help`
   */
  async checkOut(): Promise<PoolConnection> {
    let connection: PoolConnection
    try {
      connection = await this.pool.getConnection()
    } catch (error) {
      this.explain(error)
      throw error
    }
    this.watch(connection.connection)
    return connection
  }

  /**
   * Does something in a short transaction of its own, and does it again if the database ended that because of a deadlock,
   * since nothing of it was kept. Even a single statement needs one, also if it only reads: for its isolation level, and
   * because a session without `autocommit` would leave its transaction open, and later read what was there at the time.
   * @param work what to do on the transaction's connection
   * @param lockTimeoutS how many seconds a statement waits for a lock, rather than what the session is set to
   */
  async inTransaction<TResult>(
    work: (connection: PoolConnection) => Promise<TResult>,
    lockTimeoutS?: number
  ): Promise<TResult> {
    const hasOwnSettings = lockTimeoutS !== undefined
    for (let tries = 1; ; tries++) {
      const connection = await this.checkOut()
      try {
        if (hasOwnSettings) {
          await run(
            connection,
            `set session innodb_lock_wait_timeout = ${lockTimeoutS}, lock_wait_timeout = ${lockTimeoutS}`
          )
        }
        await begin(connection)
        const result = await work(connection)
        await run(connection, COMMIT)
        if (hasOwnSettings) {
          connection.destroy()
        } else {
          connection.release()
        }
        return result
      } catch (error) {
        await this.rollBack(
          connection,
          hasOwnSettings || isReadOnlyError(error)
        )
        if (
          tries === MAX_TRIES ||
          !hasErrorNumber(error, ErrorNumber.Deadlock)
        ) {
          throw error
        }
        this.logger()?.debug('A transaction deadlocked, so it is tried again', {
          tries
        })
      }
      await sleep(Math.random() * Math.min(2 ** tries * 5, MAX_RETRY_DELAY_MS))
    }
  }

  /**
   * Ends the pool, including one that was passed in
   * @param signal once it's aborted, the connections of a pool it made are destroyed. It can't destroy those of one that
   * was passed in, so it only stops waiting for them.
   */
  async dispose(signal?: AbortSignal): Promise<void> {
    await closeOrDestroy(
      async () => {
        await this.pool.end()
        await this.closed()
      },
      () => this.destroy(),
      signal
    )
  }

  private async rollBack(
    connection: PoolConnection,
    isDisposable: boolean
  ): Promise<void> {
    try {
      await run(connection, ROLLBACK)
      if (isDisposable) {
        connection.destroy()
      } else {
        connection.release()
      }
    } catch {
      // What failed is thrown already, and closing the connection rolls back too
      connection.destroy()
    }
  }

  private watch(connection: PoolConnection['connection']): void {
    if (this.watched.has(connection)) {
      return
    }
    this.watched.add(connection)
    connection.on('error', (error: Error) => {
      const context = { error: serializeError(error) }
      if (this.idle.has(connection)) {
        // The server closes one that's idle for its wait_timeout
        this.logger()?.debug(
          'An idle connection to MySQL was closed. The pool connects again when one is needed.',
          context
        )
        return
      }
      this.logger()?.warn(
        'Lost a connection to MySQL. The pool connects again when one is needed, and the database rolls back what was not committed.',
        context
      )
    })
  }

  /**
   * Adds what tracks the sockets to connection settings, and TCP keepalive. Ending the pool waits for the database, so a
   * database that doesn't answer needs its sockets destroyed.
   */
  private track(settings: PoolOptions): PoolOptions {
    const createSocket = settings.stream as
      ((options: StreamOptions) => Socket) | undefined
    return {
      ...settings,
      keepAliveInitialDelay:
        settings.keepAliveInitialDelay ?? KEEP_ALIVE_DELAY_MS,
      stream: (options: StreamOptions) => {
        const socket =
          createSocket?.(options) ?? this.createSocket(options.config)
        this.sockets.add(socket)
        socket.once('close', () => this.sockets.delete(socket))
        if (this.isDestroyed) {
          process.nextTick(() => socket.destroy())
        }
        return socket
      }
    }
  }

  /**
   * Creates a socket as the driver does when it isn't given one
   */
  private createSocket({
    socketPath,
    host,
    port,
    enableKeepAlive,
    keepAliveInitialDelay
  }: StreamOptions['config']): Socket {
    if (socketPath) {
      return connect(socketPath)
    }
    const socket = connect(port, host)
    socket.setNoDelay(true)
    if (enableKeepAlive) {
      socket.setKeepAlive(true, keepAliveInitialDelay)
    }
    return socket
  }

  /**
   * Waits for the database to close the connections that were ended, or closes them if it doesn't, since an open one keeps
   * the process running
   */
  private async closed(): Promise<void> {
    const timeout = setTimeout(() => this.destroy(), CLOSE_TIMEOUT_MS)
    try {
      await Promise.all(
        [...this.sockets].map(
          async socket =>
            new Promise(resolve => {
              socket.once('close', resolve)
            })
        )
      )
    } finally {
      clearTimeout(timeout)
    }
  }

  /**
   * Closes every connection at once, so whatever waits on one rejects. None can be made after it.
   */
  private destroy(): void {
    this.isDestroyed = true
    this.sockets.forEach(socket => socket.destroy())
  }

  /**
   * Makes an error of connecting say which adapter and setting it was, without the user and password in it
   */
  private explain(error: unknown): void {
    explainError(error, () => {
      const failure = `${MYSQL_PERSISTENCE_NAME} can't connect to MySQL`
      const { uri } = this.settings
      if (uri && isMisread(uri)) {
        return {
          summary: `${failure}. Check that the \`uri\` in its \`connection\` setting is a valid URL, with characters such as # and / in the password percent-encoded`,
          help: HELP
        }
      }
      const address = this.address()
      return {
        summary: `${failure}${address ? ` at ${address}` : ''}. Check its \`connection\` setting`,
        help: HELP
      }
    })
  }

  /**
   * Where the pool connects to, if it can be read from it
   */
  private address(): string | undefined {
    const { connectionConfig } = this.pool.pool.config as unknown as Partial<{
      connectionConfig: StreamOptions['config']
    }>
    return (
      connectionConfig &&
      (connectionConfig.socketPath ??
        `${connectionConfig.host}:${connectionConfig.port}`)
    )
  }
}
